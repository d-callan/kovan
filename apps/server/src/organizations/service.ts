import {
  canAdministerOrg,
  isFullOrgRole,
  type OrgInviteRole,
  type OrgMember,
  type OrgRole,
} from '@kovan/shared';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { randomToken, sha256 } from '../crypto.js';
import type { Db } from '../db/client.js';
import {
  orgInvites,
  orgMembers,
  orgs,
  projectParticipants,
  projects,
  users,
  workspaceMembers,
  workspaces,
} from '../db/schema.js';
import { conflict, forbidden, notFound } from '../errors.js';

const ORG_INVITE_DAYS = 14;
const rank: Record<OrgRole, number> = { collaborator: 0, member: 1, admin: 2, owner: 3 };

/** Organization membership and full-member invitations. Project-only access uses project invitations instead. */
export class Organizations {
  constructor(private readonly db: Db) {}

  async role(orgId: string, userId: string): Promise<OrgRole | null> {
    const [row] = /^[0-9a-f-]{36}$/i.test(orgId)
      ? await this.db
          .select({ role: orgMembers.role })
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)))
      : [];
    return row?.role ?? null;
  }

  async requireRole(orgId: string, userId: string): Promise<OrgRole> {
    const role = await this.role(orgId, userId);
    if (!role) throw notFound('Organization not found');
    return role;
  }

  async requireAdmin(orgId: string, userId: string): Promise<OrgRole> {
    const role = await this.requireRole(orgId, userId);
    if (!canAdministerOrg(role))
      throw forbidden('Only an organization owner or admin can do this.');
    return role;
  }

  /** The organization directory is for full members; collaborators only see their project participants. */
  async members(orgId: string, userId: string): Promise<OrgMember[]> {
    const actorRole = await this.requireRole(orgId, userId);
    if (!isFullOrgRole(actorRole))
      throw forbidden('Project collaborators do not have access to the organization directory.');
    const rows = await this.db
      .select({
        orgId: orgMembers.orgId,
        userId: users.id,
        name: users.name,
        githubLogin: users.githubLogin,
        avatarUrl: users.avatarUrl,
        email: users.email,
        role: orgMembers.role,
        createdAt: orgMembers.createdAt,
      })
      .from(orgMembers)
      .innerJoin(users, eq(users.id, orgMembers.userId))
      .where(and(eq(orgMembers.orgId, orgId), eq(users.kind, 'human')))
      .orderBy(users.name);
    const admin = canAdministerOrg(actorRole);
    return rows.map((row) => ({
      ...row,
      email: admin ? row.email : null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  private async member(orgId: string, userId: string) {
    const [row] = await this.db
      .select()
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    return row ?? null;
  }

  private async ownerCount(orgId: string, exceptUserId?: string): Promise<number> {
    const rows = await this.db
      .select({ userId: orgMembers.userId })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.orgId, orgId),
          eq(orgMembers.role, 'owner'),
          exceptUserId ? ne(orgMembers.userId, exceptUserId) : undefined,
        ),
      );
    return rows.length;
  }

  /**
   * Owners can assign every role. Admins can promote a collaborator to full member or return a
   * member to collaborator access, but cannot create or change owners/admins.
   */
  async changeRole(
    orgId: string,
    actorUserId: string,
    targetUserId: string,
    role: OrgRole,
  ): Promise<void> {
    const actorRole = await this.requireAdmin(orgId, actorUserId);
    const target = await this.member(orgId, targetUserId);
    if (!target) throw notFound('Member not found');
    if (actorRole === 'admin') {
      const ordinary = (r: OrgRole) => r === 'collaborator' || r === 'member';
      if (!ordinary(target.role) || !ordinary(role))
        throw forbidden('Only an organization owner can change owner or admin roles.');
    }
    if (
      target.role === 'owner' &&
      role !== 'owner' &&
      (await this.ownerCount(orgId, targetUserId)) === 0
    )
      throw conflict('An organization needs at least one owner');
    await this.db.transaction(async (tx) => {
      await tx
        .update(orgMembers)
        .set({ role })
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, targetUserId)));
      // Demoting a full member to project-only access must not leave broad legacy workspace
      // access behind. Explicit project participant rows survive: they are the narrow access.
      if (isFullOrgRole(target.role) && !isFullOrgRole(role)) {
        const wsRows = await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.orgId, orgId));
        const workspaceIds = wsRows.map((row) => row.id);
        if (workspaceIds.length > 0)
          await tx
            .delete(workspaceMembers)
            .where(
              and(
                inArray(workspaceMembers.workspaceId, workspaceIds),
                eq(workspaceMembers.userId, targetUserId),
              ),
            );
      }
    });
  }

  async removeMember(orgId: string, actorUserId: string, targetUserId: string): Promise<OrgRole> {
    const target = await this.member(orgId, targetUserId);
    if (!target) throw notFound('Member not found');
    if (targetUserId !== actorUserId) {
      const actorRole = await this.requireAdmin(orgId, actorUserId);
      if (actorRole === 'admin' && (target.role === 'owner' || target.role === 'admin'))
        throw forbidden('Only an organization owner can remove an owner or admin.');
    }
    if (target.role === 'owner' && (await this.ownerCount(orgId, targetUserId)) === 0)
      throw conflict('An organization needs at least one owner');
    await this.db.transaction(async (tx) => {
      await tx
        .delete(orgMembers)
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, targetUserId)));
      const wsRows = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.orgId, orgId));
      const workspaceIds = wsRows.map((row) => row.id);
      if (workspaceIds.length > 0)
        await tx
          .delete(workspaceMembers)
          .where(
            and(
              inArray(workspaceMembers.workspaceId, workspaceIds),
              eq(workspaceMembers.userId, targetUserId),
            ),
          );
      const projectRows = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.orgId, orgId));
      const projectIds = projectRows.map((row) => row.id);
      if (projectIds.length > 0)
        await tx
          .delete(projectParticipants)
          .where(
            and(
              inArray(projectParticipants.projectId, projectIds),
              eq(projectParticipants.userId, targetUserId),
            ),
          );
    });
    return target.role;
  }

  async invites(orgId: string, userId: string) {
    await this.requireAdmin(orgId, userId);
    const rows = await this.db
      .select()
      .from(orgInvites)
      .where(
        and(
          eq(orgInvites.orgId, orgId),
          isNull(orgInvites.acceptedAt),
          isNull(orgInvites.revokedAt),
          sql`${orgInvites.expiresAt} > now()`,
        ),
      );
    return rows.map((row) => ({
      id: row.id,
      orgId: row.orgId,
      githubLogin: row.githubLogin,
      email: row.email,
      role: row.role,
      invitedBy: row.invitedBy,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    }));
  }

  private async matchingUser(githubLogin: string | null, email: string | null) {
    const matches = [];
    if (githubLogin) matches.push(sql`lower(${users.githubLogin}) = lower(${githubLogin})`);
    if (email)
      matches.push(
        sql`(lower(${users.email}) = lower(${email}) and ${users.emailVerifiedAt} is not null)`,
      );
    if (matches.length === 0) return null;
    const [row] = await this.db
      .select()
      .from(users)
      .where(sql.join(matches, sql` or `));
    return row ?? null;
  }

  async invite(
    orgId: string,
    userId: string,
    input: {
      githubLogin?: string | undefined;
      email?: string | undefined;
      role: OrgInviteRole;
      expiresInDays?: number | undefined;
    },
  ) {
    const actorRole = await this.requireAdmin(orgId, userId);
    if (actorRole === 'admin' && input.role !== 'member')
      throw forbidden(
        'Organization admins can invite full members; only owners can invite admins or owners.',
      );
    const existing = await this.matchingUser(input.githubLogin ?? null, input.email ?? null);
    if (existing) {
      const membership = await this.member(orgId, existing.id);
      if (membership && rank[membership.role] >= rank[input.role])
        throw conflict(`${existing.name} is already in this organization`);
    }
    const token = randomToken();
    const expiresAt = new Date(Date.now() + (input.expiresInDays ?? ORG_INVITE_DAYS) * 86_400_000);
    const [invite] = await this.db
      .insert(orgInvites)
      .values({
        orgId,
        githubLogin: input.githubLogin ?? null,
        email: input.email ?? null,
        role: input.role,
        invitedBy: userId,
        expiresAt,
        tokenHash: sha256(token),
      })
      .returning();
    return { invite: invite!, token };
  }

  async revokeInvite(orgId: string, inviteId: string, userId: string) {
    await this.requireAdmin(orgId, userId);
    const [revoked] = await this.db
      .update(orgInvites)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(orgInvites.id, inviteId),
          eq(orgInvites.orgId, orgId),
          isNull(orgInvites.acceptedAt),
        ),
      )
      .returning();
    if (!revoked) throw notFound('Invite not found');
    return revoked;
  }

  async inviteByToken(token: string) {
    const [row] = token
      ? await this.db
          .select()
          .from(orgInvites)
          .where(eq(orgInvites.tokenHash, sha256(token)))
      : [];
    if (!row) throw notFound('This invite link is not valid. Ask for a new one.');
    return row;
  }

  async inviteLookup(token: string) {
    const invite = await this.inviteByToken(token);
    const [org] = await this.db.select().from(orgs).where(eq(orgs.id, invite.orgId));
    if (!org) throw notFound('This organization no longer exists.');
    const inviter = invite.invitedBy
      ? (
          await this.db
            .select({ name: users.name })
            .from(users)
            .where(eq(users.id, invite.invitedBy))
        )[0]
      : null;
    const expired = invite.expiresAt.getTime() <= Date.now();
    return {
      status: invite.revokedAt
        ? ('revoked' as const)
        : invite.acceptedAt
          ? ('accepted' as const)
          : expired
            ? ('expired' as const)
            : ('pending' as const),
      organizationName: org.name,
      inviterName: inviter?.name ?? null,
      role: invite.role,
      sentTo: invite.email ?? `@${invite.githubLogin}`,
      expiresAt: invite.expiresAt.toISOString(),
    };
  }

  /** Acceptance upgrades collaborator access when the invitation is for full membership; it never downgrades. */
  async acceptInvite(token: string, userId: string) {
    const invite = await this.inviteByToken(token);
    if (invite.revokedAt) throw conflict('This invite was taken back. Ask for a new one.');
    if (invite.expiresAt.getTime() <= Date.now())
      throw conflict('This invite has expired. Ask for a new one.');
    if (invite.acceptedAt && invite.acceptedBy !== userId)
      throw conflict('Someone already joined with this invite. Ask for a new one.');
    const [org] = await this.db.select().from(orgs).where(eq(orgs.id, invite.orgId));
    if (!org) throw notFound('This organization no longer exists.');

    await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, invite.orgId), eq(orgMembers.userId, userId)));
      if (!current) {
        await tx.insert(orgMembers).values({ orgId: invite.orgId, userId, role: invite.role });
      } else if (rank[current.role] < rank[invite.role]) {
        await tx
          .update(orgMembers)
          .set({ role: invite.role })
          .where(and(eq(orgMembers.orgId, invite.orgId), eq(orgMembers.userId, userId)));
      }
      if (!invite.acceptedAt)
        await tx
          .update(orgInvites)
          .set({ acceptedAt: new Date(), acceptedBy: userId })
          .where(eq(orgInvites.id, invite.id));
    });
    return {
      orgId: org.id,
      organizationName: org.name,
      role: (await this.role(org.id, userId)) ?? invite.role,
    };
  }
}
