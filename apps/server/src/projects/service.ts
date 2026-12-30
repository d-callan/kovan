import {
  canAdministerOrg,
  isFullOrgRole,
  type CreateProjectSchema,
  type OrgRole,
  type Project,
  type ProjectAccess,
  type ProjectGraduation,
  type ProjectMessage,
  type ProjectPlan,
  type ProjectParticipant,
  type UpdateProjectSchema,
  type ProjectAgentRequest,
} from '@kovan/shared';
import { and, desc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import { randomToken, sha256 } from '../crypto.js';
import type { Db } from '../db/client.js';
import {
  projectAgentRequests,
  orgMembers,
  orgs,
  aiAgents,
  projectGraduationApprovals,
  projectInvites,
  projectMessages,
  projectParticipants,
  projectPlanRevisions,
  projects,
  tasks as sessions,
  users,
  workspaces,
} from '../db/schema.js';
import { conflict, forbidden, notFound } from '../errors.js';
import { actingPrincipal } from '../scope.js';

type ProjectRow = typeof projects.$inferSelect;
type ParticipantRow = typeof projectParticipants.$inferSelect;

const PROJECT_INVITE_DAYS = 14;

interface Access {
  project: ProjectRow;
  orgRole: OrgRole;
  participant: ParticipantRow | null;
  access: ProjectAccess;
  canManage: boolean;
}

/** Project authorization: full org membership is implicit; collaborators need explicit participation. */
export class Projects {
  constructor(private readonly db: Db) {}

  async orgRole(orgId: string, userId: string): Promise<OrgRole | null> {
    const [row] = await this.db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    return row?.role ?? null;
  }

  private async workspace(workspaceId: string) {
    const [row] = /^[0-9a-f-]{36}$/i.test(workspaceId)
      ? await this.db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
      : [];
    if (!row) throw notFound('Workspace not found');
    return row;
  }

  private toProject(row: ProjectRow, access: ProjectAccess, canManage: boolean): Project {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      orgId: row.orgId,
      name: row.name,
      summary: row.summary,
      color: row.color,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      archivedAt: row.archivedAt?.toISOString() ?? null,
      mode: row.mode,
      isDefault: row.isDefault,
      access,
      canManage,
    };
  }

  private shape(row: ProjectRow, participant: ParticipantRow | null, orgRole: OrgRole) {
    if (participant?.role === 'owner') return { access: 'owner' as const, canManage: true };
    if (isFullOrgRole(orgRole))
      return { access: 'organization' as const, canManage: canAdministerOrg(orgRole) };
    if (participant) return { access: 'participant' as const, canManage: false };
    return null;
  }

  private async projectPrincipal(userId: string) {
    return actingPrincipal(this.db, userId);
  }

  /** A caller's access to one project, or null when the project may not be revealed. */
  async access(projectId: string, userId: string): Promise<Access | null> {
    const [project] = /^[0-9a-f-]{36}$/i.test(projectId)
      ? await this.db.select().from(projects).where(eq(projects.id, projectId))
      : [];
    if (!project || project.isSystem) return null;
    const principal = await this.projectPrincipal(userId);
    if (!principal) return null;
    if (principal.workspaceId && principal.workspaceId !== project.workspaceId) return null;
    if (principal.orgId && principal.orgId !== project.orgId) return null;
    const orgRole = await this.orgRole(project.orgId, principal.id);
    if (!orgRole) return null;
    const [participant] = await this.db
      .select()
      .from(projectParticipants)
      .where(
        and(
          eq(projectParticipants.projectId, project.id),
          eq(projectParticipants.userId, principal.id),
        ),
      );
    const shaped = this.shape(project, participant ?? null, orgRole);
    if (!shaped) return null;
    return { project, orgRole, participant: participant ?? null, ...shaped };
  }

  async require(projectId: string, userId: string): Promise<Access> {
    const access = await this.access(projectId, userId);
    if (!access) throw notFound('Project not found');
    return access;
  }

  async requireManage(projectId: string, userId: string): Promise<Access> {
    const access = await this.require(projectId, userId);
    if (!access.canManage)
      throw forbidden(
        'Only a project owner or an organization administrator can manage this project.',
      );
    return access;
  }

  /**
   * Graduation state: the project owner/creator approves by default — and since ownership is
   * manageable per project, the owner role IS the stakeholder list: a project that needs more
   * sign-off adds the stakeholders as owners. Org members without ownership cannot approve.
   */
  async graduation(projectId: string, userId: string): Promise<ProjectGraduation> {
    await this.require(projectId, userId);
    const owners = await this.db
      .select({ userId: users.id, name: users.name })
      .from(projectParticipants)
      .innerJoin(users, eq(users.id, projectParticipants.userId))
      .where(
        and(eq(projectParticipants.projectId, projectId), eq(projectParticipants.role, 'owner')),
      );
    const approved = await this.db
      .select({ userId: users.id, name: users.name })
      .from(projectGraduationApprovals)
      .innerJoin(users, eq(users.id, projectGraduationApprovals.userId))
      .where(eq(projectGraduationApprovals.projectId, projectId));
    const ownerIds = new Set(owners.map((o) => o.userId));
    const validApproved = approved.filter((a) => ownerIds.has(a.userId));
    return {
      projectId,
      required: owners,
      approved: validApproved,
      complete: owners.length > 0 && validApproved.length >= owners.length,
    };
  }

  /**
   * Records the caller's approval; when every owner-participant has approved, the project
   * graduates to implementation mode. Returns whether the mode changed.
   */
  async approveGraduation(projectId: string, userId: string): Promise<boolean> {
    const access = await this.require(projectId, userId);
    if (access.project.mode === 'implementation') return false;
    if (access.participant?.role !== 'owner')
      throw forbidden(
        'Graduation approval belongs to the project owners. Ask one of them to approve, or to make you an owner.',
      );
    await this.db
      .insert(projectGraduationApprovals)
      .values({ projectId, userId })
      .onConflictDoNothing();
    const state = await this.graduation(projectId, userId);
    if (!state.complete) return false;
    await this.db
      .update(projects)
      .set({ mode: 'implementation' })
      .where(eq(projects.id, projectId));
    // Graduation ends planning: every agent's continuous planning session in the project
    // closes with it. Returning to planning starts fresh sessions on the next mention —
    // harness continuity does not survive the transition, which is honest: a graduated
    // project's execution context is implementation work now.
    await this.db
      .update(sessions)
      .set({ status: 'ended' })
      .where(
        and(
          eq(sessions.projectId, projectId),
          eq(sessions.kind, 'planning'),
          eq(sessions.status, 'active'),
        ),
      );
    return true;
  }

  /** Takes back the caller's approval, while the project is still planning. */
  async rescindGraduation(projectId: string, userId: string): Promise<void> {
    const access = await this.require(projectId, userId);
    if (access.project.mode === 'implementation')
      throw conflict('The project already graduated; return it to planning instead.');
    await this.db
      .delete(projectGraduationApprovals)
      .where(
        and(
          eq(projectGraduationApprovals.projectId, projectId),
          eq(projectGraduationApprovals.userId, userId),
        ),
      );
  }

  /** Returns the project to planning mode (owner action), clearing all approvals. */
  async returnToPlanning(projectId: string, userId: string): Promise<void> {
    const access = await this.require(projectId, userId);
    if (access.participant?.role !== 'owner')
      throw forbidden('Only a project owner can return the project to planning.');
    await this.db.update(projects).set({ mode: 'planning' }).where(eq(projects.id, projectId));
    await this.db
      .delete(projectGraduationApprovals)
      .where(eq(projectGraduationApprovals.projectId, projectId));
  }

  /**
   * Finds or creates the project's continuous planning presence: one active planning-kind
   * session per project. Lanes in it are ordinary lanes — machines execute them, harness
   * sessions persist across mentions exactly as they persist across turns.
   */
  /**
   * One continuous planning session per (project, agent): the persona's persistent harness
   * session, reused across every mention of it until the project graduates. People share
   * the project's conversation and plan; each agent's continuity is its own.
   */
  async planningTask(
    projectId: string,
    sponsorId: string,
    agent: { id: string; name: string },
  ): Promise<string> {
    const access = await this.require(projectId, sponsorId);
    const [existing] = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, projectId),
          eq(sessions.kind, 'planning'),
          eq(sessions.agentUserId, agent.id),
          eq(sessions.status, 'active'),
        ),
      )
      .limit(1);
    if (existing) return existing.id;
    const [row] = await this.db
      .insert(sessions)
      .values({
        workspaceId: access.project.workspaceId,
        projectId,
        kind: 'planning',
        agentUserId: agent.id,
        title: `Planning — ${access.project.name} — ${agent.name}`,
        branch: null,
        createdBy: sponsorId,
      })
      .returning();
    return row!.id;
  }

  /**
   * The context a mentioned planning agent works with: the current plan document and the
   * recent conversation window, then the mention itself. Deliberately simple to start —
   * tune the window or add summaries only if this proves insufficient.
   */
  async planningContext(projectId: string, windowSize = 50): Promise<string> {
    // Server-internal assembly: read the current revision directly rather than as a user.
    const [plan] = await this.db
      .select({ body: projectPlanRevisions.body })
      .from(projectPlanRevisions)
      .where(eq(projectPlanRevisions.projectId, projectId))
      .orderBy(desc(projectPlanRevisions.revision))
      .limit(1);
    const messages = await this.db
      .select({
        name: users.name,
        body: projectMessages.body,
        createdAt: projectMessages.createdAt,
      })
      .from(projectMessages)
      .innerJoin(users, eq(users.id, projectMessages.userId))
      .where(eq(projectMessages.projectId, projectId))
      .orderBy(desc(projectMessages.createdAt))
      .limit(windowSize);
    const parts: string[] = [];
    if (plan?.body) parts.push(`## The project's current plan document\n\n${plan.body}`);
    if (messages.length > 0) {
      const ordered = messages.reverse();
      parts.push(
        `## The recent project conversation\n\n${ordered.map((m) => `${m.name}: ${m.body}`).join('\n\n')}`,
      );
    }
    return parts.join('\n\n---\n\n');
  }

  /** The mentioner's own AI teammates in this project's workspace, by user id. */
  async ownAgents(
    projectId: string,
    userId: string,
  ): Promise<{ id: string; name: string; instructions: string }[]> {
    const access = await this.require(projectId, userId);
    const rows = await this.db
      .select({
        id: aiAgents.userId,
        name: users.name,
        instructions: aiAgents.instructions,
      })
      .from(aiAgents)
      .innerJoin(users, eq(users.id, aiAgents.userId))
      .where(
        and(eq(aiAgents.workspaceId, access.project.workspaceId), eq(aiAgents.createdBy, userId)),
      );
    return rows;
  }

  /** Every AI teammate in the project's workspace, with ownership, for mention matching. */
  async workspaceAgents(
    projectId: string,
    userId: string,
  ): Promise<{ id: string; name: string; instructions: string; ownerId: string }[]> {
    const access = await this.require(projectId, userId);
    const rows = await this.db
      .select({
        id: aiAgents.userId,
        name: users.name,
        instructions: aiAgents.instructions,
        ownerId: aiAgents.createdBy,
      })
      .from(aiAgents)
      .innerJoin(users, eq(users.id, aiAgents.userId))
      .where(eq(aiAgents.workspaceId, access.project.workspaceId));
    return rows.flatMap((r) => (r.ownerId ? [{ ...r, ownerId: r.ownerId }] : []));
  }

  /** An approval request per mentioned teammate the author does not own; deduped while pending. */
  async requestAgents(
    projectId: string,
    messageId: string,
    requesterId: string,
    agents: { id: string; ownerId: string }[],
  ): Promise<void> {
    for (const agent of agents) {
      const [existing] = await this.db
        .select({ id: projectAgentRequests.id })
        .from(projectAgentRequests)
        .where(
          and(
            eq(projectAgentRequests.projectId, projectId),
            eq(projectAgentRequests.agentUserId, agent.id),
            eq(projectAgentRequests.status, 'pending'),
          ),
        )
        .limit(1);
      if (existing) continue;
      await this.db
        .insert(projectAgentRequests)
        .values({
          projectId,
          messageId,
          requesterId,
          agentUserId: agent.id,
          ownerId: agent.ownerId,
        })
        .onConflictDoNothing();
    }
  }

  /** Requests the caller must answer (owns the teammate) or is waiting on (asked). */
  async agentRequests(projectId: string, userId: string): Promise<ProjectAgentRequest[]> {
    await this.require(projectId, userId);
    const owners = alias(users, 'owners');
    const rows = await this.db
      .select({
        id: projectAgentRequests.id,
        projectId: projectAgentRequests.projectId,
        status: projectAgentRequests.status,
        ownerId: projectAgentRequests.ownerId,
        createdAt: projectAgentRequests.createdAt,
        agentName: users.name,
        requesterName: owners.name,
      })
      .from(projectAgentRequests)
      .innerJoin(users, eq(users.id, projectAgentRequests.agentUserId))
      .innerJoin(owners, eq(owners.id, projectAgentRequests.requesterId))
      .where(
        and(
          eq(projectAgentRequests.projectId, projectId),
          or(
            eq(projectAgentRequests.ownerId, userId),
            eq(projectAgentRequests.requesterId, userId),
          ),
        ),
      )
      .orderBy(desc(projectAgentRequests.createdAt));
    return rows.map((r) => ({
      id: r.id,
      projectId: r.projectId,
      status: r.status as ProjectAgentRequest['status'],
      agentName: r.agentName,
      requesterName: r.requesterName,
      mine: r.ownerId === userId,
      createdAt: r.createdAt!.toISOString(),
    }));
  }

  /** The owner answers: approval returns what the dispatch needs; decline just closes. */
  async answerAgentRequest(
    requestId: string,
    ownerId: string,
    approve: boolean,
  ): Promise<{
    projectId: string;
    agentUserId: string;
    requesterName: string;
    mentionText: string;
  } | null> {
    const [row] = await this.db
      .select()
      .from(projectAgentRequests)
      .where(eq(projectAgentRequests.id, requestId));
    if (!row || row.ownerId !== ownerId) throw notFound('Request not found');
    if (row.status !== 'pending') throw conflict('This request was already answered.');
    await this.db
      .update(projectAgentRequests)
      .set({ status: approve ? 'approved' : 'declined', answeredAt: new Date() })
      .where(eq(projectAgentRequests.id, row.id));
    if (!approve) return null;
    const [message] = await this.db
      .select({ body: projectMessages.body })
      .from(projectMessages)
      .where(eq(projectMessages.id, row.messageId));
    const [requesterUser] = await this.db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, row.requesterId));
    return {
      projectId: row.projectId,
      agentUserId: row.agentUserId,
      requesterName: requesterUser?.name ?? 'A teammate',
      mentionText: message?.body ?? '',
    };
  }

  /** The project's living plan document: its current revision, or revision 0 when never written. */
  async getPlan(projectId: string, userId: string): Promise<ProjectPlan> {
    await this.require(projectId, userId);
    const [row] = await this.db
      .select()
      .from(projectPlanRevisions)
      .where(eq(projectPlanRevisions.projectId, projectId))
      .orderBy(sql`${projectPlanRevisions.revision} desc`)
      .limit(1);
    if (!row)
      return {
        projectId,
        revision: 0,
        body: '',
        authorUserId: null,
        authorName: null,
        updatedAt: null,
      };
    const author = row.authorUserId
      ? await this.db.select({ name: users.name }).from(users).where(eq(users.id, row.authorUserId))
      : [];
    return {
      projectId,
      revision: row.revision,
      body: row.body,
      authorUserId: row.authorUserId,
      authorName: author[0]?.name ?? null,
      updatedAt: row.createdAt.toISOString(),
    };
  }

  /**
   * Saves the next plan revision. The save must build on the current revision: a stale base
   * conflicts rather than silently overwriting someone else's edit.
   */
  async savePlan(
    projectId: string,
    userId: string,
    baseRevision: number,
    body: string,
  ): Promise<ProjectPlan> {
    await this.require(projectId, userId);
    const current = await this.getPlan(projectId, userId);
    if (baseRevision !== current.revision)
      throw conflict(
        `The plan is at revision ${current.revision}, not ${baseRevision}. Load the latest and merge your changes.`,
      );
    const revision = current.revision + 1;
    // The unique constraint is the real race guard: two concurrent saves cannot both land,
    // and the loser gets the same honest conflict as a stale base.
    try {
      await this.db.insert(projectPlanRevisions).values({
        projectId,
        revision,
        body,
        authorUserId: userId,
      });
    } catch (error) {
      if (error instanceof Error && /duplicate key|unique/i.test(error.message))
        throw conflict(
          `The plan is at revision ${revision} now. Load the latest and merge your changes.`,
        );
      throw error;
    }
    return {
      projectId,
      revision,
      body,
      authorUserId: userId,
      authorName: null,
      updatedAt: new Date().toISOString(),
    };
  }

  /** The project's durable conversation, oldest first. */
  async listMessages(projectId: string, userId: string, limit = 200): Promise<ProjectMessage[]> {
    await this.require(projectId, userId);
    const rows = await this.db
      .select({
        id: projectMessages.id,
        projectId: projectMessages.projectId,
        userId: users.id,
        name: users.name,
        avatarUrl: users.avatarUrl,
        body: projectMessages.body,
        createdAt: projectMessages.createdAt,
      })
      .from(projectMessages)
      .innerJoin(users, eq(users.id, projectMessages.userId))
      .where(eq(projectMessages.projectId, projectId))
      .orderBy(projectMessages.createdAt)
      .limit(limit);
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  /** Posts to the project's conversation; everyone with project access may speak. */
  async postMessage(
    projectId: string,
    userId: string,
    body: string,
    opts: { skipAccessCheck?: boolean } = {},
  ): Promise<ProjectMessage> {
    // skipAccessCheck is for server-vouched posts only: an agent's reply, delivered by its
    // machine connector — the agent user has no project access of its own to check.
    if (!opts.skipAccessCheck) await this.require(projectId, userId);
    const [row] = await this.db
      .insert(projectMessages)
      .values({ projectId, userId, body })
      .returning();
    const [author] = await this.db.select().from(users).where(eq(users.id, userId));
    return {
      id: row!.id,
      projectId,
      userId,
      name: author!.name,
      avatarUrl: author!.avatarUrl,
      body: row!.body,
      createdAt: row!.createdAt.toISOString(),
    };
  }

  /** Projects across an organization visible to this caller. */
  async listOrg(orgId: string, userId: string): Promise<Project[]> {
    const principal = await this.projectPrincipal(userId);
    if (!principal) throw notFound('Organization not found');
    if (principal.workspaceId) throw notFound('Organization not found');
    if (principal.orgId && principal.orgId !== orgId) throw notFound('Organization not found');
    const orgRole = await this.orgRole(orgId, principal.id);
    if (!orgRole) throw notFound('Organization not found');
    const rows = await this.db
      .select()
      .from(projects)
      .where(and(eq(projects.orgId, orgId), eq(projects.isSystem, false)))
      .orderBy(projects.name);
    const mine = await this.db
      .select()
      .from(projectParticipants)
      .where(eq(projectParticipants.userId, principal.id));
    const byProject = new Map(mine.map((p) => [p.projectId, p]));
    return rows.flatMap((row) => {
      const shaped = this.shape(row, byProject.get(row.id) ?? null, orgRole);
      return shaped ? [this.toProject(row, shaped.access, shaped.canManage)] : [];
    });
  }

  /** One visible project in its response shape. */
  async get(projectId: string, userId: string): Promise<Project> {
    const access = await this.require(projectId, userId);
    return this.toProject(access.project, access.access, access.canManage);
  }

  /** Projects in a workspace visible to this caller. */
  async list(workspaceId: string, userId: string): Promise<Project[]> {
    const workspace = await this.workspace(workspaceId);
    const principal = await this.projectPrincipal(userId);
    if (!principal) throw notFound('Workspace not found');
    if (principal.workspaceId && principal.workspaceId !== workspace.id)
      throw notFound('Workspace not found');
    if (principal.orgId && principal.orgId !== workspace.orgId)
      throw notFound('Workspace not found');
    const orgRole = await this.orgRole(workspace.orgId, principal.id);
    if (!orgRole) throw notFound('Workspace not found');
    const rows = await this.db
      .select()
      .from(projects)
      .where(and(eq(projects.workspaceId, workspace.id), eq(projects.isSystem, false)))
      .orderBy(projects.name);
    const mine = await this.db
      .select()
      .from(projectParticipants)
      .where(eq(projectParticipants.userId, principal.id));
    const byProject = new Map(mine.map((p) => [p.projectId, p]));
    return rows.flatMap((row) => {
      const shaped = this.shape(row, byProject.get(row.id) ?? null, orgRole);
      return shaped ? [this.toProject(row, shaped.access, shaped.canManage)] : [];
    });
  }

  async create(
    workspaceId: string,
    userId: string,
    input: z.infer<typeof CreateProjectSchema>,
  ): Promise<Project> {
    const workspace = await this.workspace(workspaceId);
    const orgRole = await this.orgRole(workspace.orgId, userId);
    if (!orgRole) throw notFound('Workspace not found');
    if (!isFullOrgRole(orgRole))
      throw forbidden('Only full organization members can create projects.');
    const created = await this.db.transaction(async (tx) => {
      const [project] = await tx
        .insert(projects)
        .values({
          workspaceId: workspace.id,
          orgId: workspace.orgId,
          name: input.name,
          summary: input.summary,
          color: input.color,
          createdBy: userId,
        })
        .returning();
      await tx.insert(projectParticipants).values({
        projectId: project!.id,
        userId,
        role: 'owner',
      });
      return project!;
    });
    return this.toProject(created, 'owner', true);
  }

  async update(
    projectId: string,
    userId: string,
    input: z.infer<typeof UpdateProjectSchema>,
  ): Promise<Project> {
    const access = await this.requireManage(projectId, userId);
    const patch: Partial<typeof projects.$inferInsert> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.summary !== undefined) patch.summary = input.summary;
    if (input.color !== undefined) patch.color = input.color;
    if (input.archived !== undefined) patch.archivedAt = input.archived ? new Date() : null;
    const [updated] = await this.db
      .update(projects)
      .set(patch)
      .where(eq(projects.id, access.project.id))
      .returning();
    return this.toProject(updated!, access.access, access.canManage);
  }

  async participants(projectId: string, userId: string): Promise<ProjectParticipant[]> {
    const access = await this.require(projectId, userId);
    const rows = await this.db
      .select({
        projectId: projectParticipants.projectId,
        userId: users.id,
        name: users.name,
        githubLogin: users.githubLogin,
        avatarUrl: users.avatarUrl,
        email: users.email,
        role: projectParticipants.role,
        invitedBy: projectParticipants.invitedBy,
        createdAt: projectParticipants.createdAt,
      })
      .from(projectParticipants)
      .innerJoin(users, eq(users.id, projectParticipants.userId))
      .where(eq(projectParticipants.projectId, access.project.id))
      .orderBy(users.name);
    return rows.map((row) => ({
      ...row,
      // Participant lists are project-scoped, not an organization directory. Only managers see emails.
      email: access.canManage ? row.email : null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async removeParticipant(
    projectId: string,
    userId: string,
    participantUserId: string,
  ): Promise<void> {
    const access = await this.require(projectId, userId);
    if (participantUserId !== userId && !access.canManage)
      throw forbidden(
        'Only a project owner or an organization administrator can remove participants.',
      );
    const [participant] = await this.db
      .select()
      .from(projectParticipants)
      .where(
        and(
          eq(projectParticipants.projectId, access.project.id),
          eq(projectParticipants.userId, participantUserId),
        ),
      );
    if (!participant) throw notFound('Participant not found');
    if (participant.role === 'owner') {
      const owners = await this.db
        .select()
        .from(projectParticipants)
        .where(
          and(
            eq(projectParticipants.projectId, access.project.id),
            eq(projectParticipants.role, 'owner'),
            ne(projectParticipants.userId, participantUserId),
          ),
        );
      if (owners.length === 0) throw conflict('A project needs at least one owner');
    }
    await this.db
      .delete(projectParticipants)
      .where(
        and(
          eq(projectParticipants.projectId, access.project.id),
          eq(projectParticipants.userId, participantUserId),
        ),
      );
  }

  /** Pending invitations visible to project managers. */
  async invites(projectId: string, userId: string) {
    const access = await this.requireManage(projectId, userId);
    const rows = await this.db
      .select()
      .from(projectInvites)
      .where(
        and(
          eq(projectInvites.projectId, access.project.id),
          isNull(projectInvites.acceptedAt),
          isNull(projectInvites.revokedAt),
          sql`${projectInvites.expiresAt} > now()`,
        ),
      );
    return rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      githubLogin: row.githubLogin,
      email: row.email,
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

  /** Creates an expiring, single-use project invitation. Acceptance is always explicit. */
  async invite(
    projectId: string,
    userId: string,
    input: { githubLogin?: string | undefined; email?: string | undefined; expiresInDays?: number },
  ): Promise<{ invite: typeof projectInvites.$inferSelect; token: string }> {
    const access = await this.requireManage(projectId, userId);
    const existing = await this.matchingUser(input.githubLogin ?? null, input.email ?? null);
    if (existing) {
      const [participant] = await this.db
        .select()
        .from(projectParticipants)
        .where(
          and(
            eq(projectParticipants.projectId, access.project.id),
            eq(projectParticipants.userId, existing.id),
          ),
        );
      if (participant) throw conflict(`${existing.name} is already a project participant`);
    }
    const token = randomToken();
    const expiresAt = new Date(
      Date.now() + (input.expiresInDays ?? PROJECT_INVITE_DAYS) * 86_400_000,
    );
    const [invite] = await this.db
      .insert(projectInvites)
      .values({
        projectId: access.project.id,
        githubLogin: input.githubLogin ?? null,
        email: input.email ?? null,
        invitedBy: userId,
        expiresAt,
        tokenHash: sha256(token),
      })
      .returning();
    return { invite: invite!, token };
  }

  async revokeInvite(projectId: string, inviteId: string, userId: string) {
    const access = await this.requireManage(projectId, userId);
    const [revoked] = await this.db
      .update(projectInvites)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(projectInvites.id, inviteId),
          eq(projectInvites.projectId, access.project.id),
          isNull(projectInvites.acceptedAt),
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
          .from(projectInvites)
          .where(eq(projectInvites.tokenHash, sha256(token)))
      : [];
    if (!row) throw notFound('This invite link is not valid. Ask for a new one.');
    return row;
  }

  async inviteLookup(token: string) {
    const invite = await this.inviteByToken(token);
    const [row] = await this.db
      .select({ project: projects, workspace: workspaces })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(eq(projects.id, invite.projectId));
    if (!row) throw notFound('This project no longer exists.');
    const [org] = await this.db.select().from(orgs).where(eq(orgs.id, row.project.orgId));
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
      projectName: row.project.name,
      workspaceName: row.workspace.name,
      organizationName: org?.name ?? '',
      repoUrl: row.workspace.repoUrl,
      inviterName: inviter?.name ?? null,
      sentTo: invite.email ?? `@${invite.githubLogin}`,
      expiresAt: invite.expiresAt.toISOString(),
    };
  }

  /**
   * Accepts one project invitation. It creates collaborator organization membership when the
   * person has no org membership yet; it never upgrades them to full organization membership.
   */
  async acceptInvite(token: string, userId: string) {
    const invite = await this.inviteByToken(token);
    if (invite.revokedAt) throw conflict('This invite was taken back. Ask for a new one.');
    if (invite.expiresAt.getTime() <= Date.now())
      throw conflict('This invite has expired. Ask for a new one.');
    if (invite.acceptedAt && invite.acceptedBy !== userId)
      throw conflict('Someone already joined with this invite. Ask for a new one.');
    const [person] = await this.db.select().from(users).where(eq(users.id, userId));
    if (!person) throw notFound('User not found');
    if (
      invite.githubLogin &&
      person.githubLogin?.toLowerCase() !== invite.githubLogin.toLowerCase()
    )
      throw forbidden('This invitation is for a different GitHub account.');
    if (
      invite.email &&
      (!person.emailVerifiedAt || person.email?.toLowerCase() !== invite.email.toLowerCase())
    )
      throw forbidden('This invitation is for a different verified email address.');
    const [project] = await this.db
      .select()
      .from(projects)
      .where(eq(projects.id, invite.projectId));
    if (!project) throw notFound('This project no longer exists.');

    await this.db.transaction(async (tx) => {
      const [membership] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, project.orgId), eq(orgMembers.userId, userId)));
      if (!membership) {
        await tx.insert(orgMembers).values({ orgId: project.orgId, userId, role: 'collaborator' });
      }
      await tx
        .insert(projectParticipants)
        .values({ projectId: project.id, userId, role: 'participant', invitedBy: invite.invitedBy })
        .onConflictDoNothing();
      if (!invite.acceptedAt) {
        await tx
          .update(projectInvites)
          .set({ acceptedAt: new Date(), acceptedBy: userId })
          .where(eq(projectInvites.id, invite.id));
      }
    });
    return { projectId: project.id, projectName: project.name, workspaceId: project.workspaceId };
  }
}
