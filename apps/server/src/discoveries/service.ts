import {
  canAdministerOrg,
  isFullOrgRole,
  redactText,
  type CreateDiscovery,
  type Discovery,
  type DiscoveryAccess,
  type DiscoveryParticipant,
  type DiscoveryMessage,
  type DiscoveryNote,
  type DiscoveryQuestion,
  type DiscoveryDecision,
  type DiscoveryExperimentProposal,
  type DiscoveryAgentRequest,
  type OrgRole,
  type UpdateDiscovery,
} from '@kovan/shared';
import { and, desc, eq, isNull, ne, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client.js';
import {
  aiAgents,
  discoveries,
  discoveryAgentRequests,
  discoveryParticipants,
  discoveryMessages,
  discoveryNoteRevisions,
  discoveryQuestions,
  discoveryDecisions,
  discoveryExperimentProposals,
  orgMembers,
  orgs,
  projectMessages,
  projectParticipants,
  projectPlanRevisions,
  projects,
  tasks as sessions,
  users,
} from '../db/schema.js';
import { conflict, forbidden, notFound } from '../errors.js';
import { actingPrincipal } from '../scope.js';

type DiscoveryRow = typeof discoveries.$inferSelect;
type ParticipantRow = typeof discoveryParticipants.$inferSelect;

interface Access {
  discovery: DiscoveryRow;
  orgRole: OrgRole;
  participant: ParticipantRow | null;
  access: DiscoveryAccess;
  canManage: boolean;
}

const slug = (title: string): string => {
  const base = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return base || 'idea';
};

/**
 * Discovery authorization mirrors project authorization, without a project/workspace
 * containment boundary: full organization members are implicit readers/writers, while
 * organization collaborators need explicit participation in the discovery.
 */
export class Discoveries {
  constructor(private readonly db: Db) {}

  async orgRole(orgId: string, userId: string): Promise<OrgRole | null> {
    const [row] = await this.db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    return row?.role ?? null;
  }

  private toDiscovery(row: DiscoveryRow, access: DiscoveryAccess, canManage: boolean): Discovery {
    return {
      id: row.id,
      orgId: row.orgId,
      brainwavesWorkspaceId: row.brainwavesWorkspaceId,
      directory: row.directory,
      title: row.title,
      summary: row.summary,
      status: row.status,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      abandonedAt: row.abandonedAt?.toISOString() ?? null,
      graduatedAt: row.graduatedAt?.toISOString() ?? null,
      graduatedWorkspaceId: row.graduatedWorkspaceId,
      graduatedProjectId: row.graduatedProjectId,
      access,
      canManage,
    };
  }

  private shape(participant: ParticipantRow | null, orgRole: OrgRole) {
    if (participant?.role === 'owner') return { access: 'owner' as const, canManage: true };
    if (isFullOrgRole(orgRole))
      return { access: 'organization' as const, canManage: canAdministerOrg(orgRole) };
    if (participant) return { access: 'participant' as const, canManage: false };
    return null;
  }

  /** A caller's access to one discovery, or null when the discovery may not be revealed. */
  async access(discoveryId: string, userId: string): Promise<Access | null> {
    const [discovery] = /^[0-9a-f-]{36}$/i.test(discoveryId)
      ? await this.db.select().from(discoveries).where(eq(discoveries.id, discoveryId))
      : [];
    if (!discovery) return null;
    const principal = await actingPrincipal(this.db, userId);
    if (!principal) return null;
    // Discoveries are organization-scoped. A workspace-contained credential cannot widen
    // itself into pre-project exploration merely because the brainwaves substrate is a workspace.
    if (principal.workspaceId) return null;
    if (principal.orgId && principal.orgId !== discovery.orgId) return null;
    const orgRole = await this.orgRole(discovery.orgId, principal.id);
    if (!orgRole) return null;
    const [participant] = await this.db
      .select()
      .from(discoveryParticipants)
      .where(
        and(
          eq(discoveryParticipants.discoveryId, discovery.id),
          eq(discoveryParticipants.userId, principal.id),
        ),
      );
    const shaped = this.shape(participant ?? null, orgRole);
    if (!shaped) return null;
    return { discovery, orgRole, participant: participant ?? null, ...shaped };
  }

  async require(discoveryId: string, userId: string): Promise<Access> {
    const access = await this.access(discoveryId, userId);
    if (!access) throw notFound('Discovery not found');
    return access;
  }

  async requireManage(discoveryId: string, userId: string): Promise<Access> {
    const access = await this.require(discoveryId, userId);
    if (!access.canManage)
      throw forbidden(
        'Only a discovery owner or an organization administrator can manage this discovery.',
      );
    return access;
  }

  async list(orgId: string, userId: string): Promise<Discovery[]> {
    const principal = await actingPrincipal(this.db, userId);
    if (!principal || principal.workspaceId || (principal.orgId && principal.orgId !== orgId))
      throw notFound('Organization not found');
    const role = await this.orgRole(orgId, principal.id);
    if (!role) throw notFound('Organization not found');
    const rows = await this.db
      .select({ discovery: discoveries, participant: discoveryParticipants })
      .from(discoveries)
      .leftJoin(
        discoveryParticipants,
        and(
          eq(discoveryParticipants.discoveryId, discoveries.id),
          eq(discoveryParticipants.userId, principal.id),
        ),
      )
      .where(eq(discoveries.orgId, orgId))
      .orderBy(desc(discoveries.createdAt));
    return rows.flatMap(({ discovery, participant }) => {
      const shaped = this.shape(participant, role);
      return shaped ? [this.toDiscovery(discovery, shaped.access, shaped.canManage)] : [];
    });
  }

  async get(discoveryId: string, userId: string): Promise<Discovery> {
    const access = await this.require(discoveryId, userId);
    return this.toDiscovery(access.discovery, access.access, access.canManage);
  }

  /** Opens an exploration. The brainwaves repository is the feature switch and its provenance substrate. */
  async create(orgId: string, userId: string, input: CreateDiscovery): Promise<Discovery> {
    const principal = await actingPrincipal(this.db, userId);
    if (!principal || principal.workspaceId || (principal.orgId && principal.orgId !== orgId))
      throw notFound('Organization not found');
    const role = await this.orgRole(orgId, principal.id);
    if (!role) throw notFound('Organization not found');
    if (!isFullOrgRole(role))
      throw forbidden('Only full organization members can start discoveries.');
    const [org] = await this.db.select().from(orgs).where(eq(orgs.id, orgId));
    if (!org?.brainwavesWorkspaceId)
      throw conflict('Configure a brainwaves repository before starting discoveries.');
    const id = randomUUID();
    const directory = `${slug(input.title)}-${id.slice(0, 8)}`;
    const row = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(discoveries)
        .values({
          id,
          orgId,
          brainwavesWorkspaceId: org.brainwavesWorkspaceId!,
          directory,
          title: input.title,
          summary: input.summary,
          createdBy: principal.id,
        })
        .returning();
      await tx.insert(discoveryParticipants).values({
        discoveryId: id,
        userId: principal.id,
        role: 'owner',
      });
      return inserted!;
    });
    return this.toDiscovery(row, 'owner', true);
  }

  async update(discoveryId: string, userId: string, patch: UpdateDiscovery): Promise<Discovery> {
    const access = await this.requireManage(discoveryId, userId);
    if (access.discovery.status === 'graduated')
      throw conflict('A graduated discovery is part of its workspace; its record is immutable.');
    const [row] = await this.db
      .update(discoveries)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(discoveries.id, discoveryId))
      .returning();
    return this.toDiscovery(row!, access.access, access.canManage);
  }

  /** Graduates into a real project, preserving provenance as an append-only plan revision. */
  async graduate(
    discoveryId: string,
    userId: string,
    project: typeof projects.$inferSelect,
  ): Promise<Discovery> {
    const access = await this.requireManage(discoveryId, userId);
    if (access.discovery.status === 'graduated')
      throw conflict('This discovery has already graduated.');
    if (project.orgId !== access.discovery.orgId)
      throw conflict("Choose a project in the discovery's organization.");
    const note = await this.getNote(discoveryId, userId);
    const [questions, decisions, proposals, messages, participants] = await Promise.all([
      this.listQuestions(discoveryId, userId),
      this.listDecisions(discoveryId, userId),
      this.listExperimentProposals(discoveryId, userId),
      this.db
        .select()
        .from(discoveryMessages)
        .where(eq(discoveryMessages.discoveryId, discoveryId))
        .orderBy(discoveryMessages.createdAt),
      this.db
        .select()
        .from(discoveryParticipants)
        .where(eq(discoveryParticipants.discoveryId, discoveryId)),
    ]);
    const line = <T extends { title: string; status: string }>(x: T, extra?: string | null) =>
      `- **${x.title}** (${x.status})${extra ? ` — ${extra}` : ''}`;
    const body = `# Graduated discovery: ${access.discovery.title}

Source discovery: \`${access.discovery.id}\`
Brainwaves directory: \`${access.discovery.directory}\`

## Summary

${access.discovery.summary || '_None._'}

## Discovery note

${note.body || '_No discovery note._'}

## Research questions

${questions.length ? questions.map((q) => line(q, q.answer)).join('\n') : '_None._'}

## Decisions

${decisions.length ? decisions.map((d) => line(d, d.outcome)).join('\n') : '_None._'}

## Experiment proposals

${proposals.length ? proposals.map((e) => line(e, e.hypothesis)).join('\n') : '_None._'}
`;
    const now = new Date();
    await this.db.transaction(async (tx) => {
      const [latest] = await tx
        .select({ revision: projectPlanRevisions.revision })
        .from(projectPlanRevisions)
        .where(eq(projectPlanRevisions.projectId, project.id))
        .orderBy(desc(projectPlanRevisions.revision))
        .limit(1);
      await tx.insert(projectPlanRevisions).values({
        projectId: project.id,
        revision: (latest?.revision ?? 0) + 1,
        body,
        authorUserId: userId,
      });
      for (const message of messages)
        await tx.insert(projectMessages).values({
          projectId: project.id,
          userId: message.userId,
          body: message.body,
          createdAt: message.createdAt,
        });
      for (const proposal of proposals.filter((proposal) =>
        ['accepted', 'completed'].includes(proposal.status),
      ))
        await tx.insert(sessions).values({
          workspaceId: project.workspaceId,
          projectId: project.id,
          title: proposal.title,
          detail: redactText(`Seeded from discovery ${access.discovery.id} experiment proposal.

Hypothesis: ${proposal.hypothesis || 'none'}

Method: ${proposal.method || 'none'}`),
          taskState: 'draft',
          createdBy: userId,
        });
      for (const participant of participants)
        await tx
          .insert(projectParticipants)
          .values({
            projectId: project.id,
            userId: participant.userId,
            role: participant.role,
            invitedBy: userId,
          })
          .onConflictDoNothing();
      const [updated] = await tx
        .update(discoveries)
        .set({
          status: 'graduated',
          graduatedAt: now,
          graduatedWorkspaceId: project.workspaceId,
          graduatedProjectId: project.id,
          updatedAt: now,
        })
        .where(and(eq(discoveries.id, discoveryId), ne(discoveries.status, 'graduated')))
        .returning();
      if (!updated) throw conflict('This discovery has already graduated.');
    });
    return this.get(discoveryId, userId);
  }

  async abandon(discoveryId: string, userId: string): Promise<Discovery> {
    const access = await this.requireManage(discoveryId, userId);
    if (access.discovery.status === 'graduated')
      throw conflict('A graduated discovery cannot be abandoned.');
    if (access.discovery.status === 'abandoned')
      return this.toDiscovery(access.discovery, access.access, access.canManage);
    const [row] = await this.db
      .update(discoveries)
      .set({ status: 'abandoned', abandonedAt: new Date(), updatedAt: new Date() })
      .where(eq(discoveries.id, discoveryId))
      .returning();
    return this.toDiscovery(row!, access.access, access.canManage);
  }

  async reopen(discoveryId: string, userId: string): Promise<Discovery> {
    const access = await this.requireManage(discoveryId, userId);
    if (access.discovery.status === 'graduated')
      throw conflict('A graduated discovery cannot be reopened.');
    if (access.discovery.status === 'active')
      return this.toDiscovery(access.discovery, access.access, access.canManage);
    const [row] = await this.db
      .update(discoveries)
      .set({ status: 'active', abandonedAt: null, updatedAt: new Date() })
      .where(eq(discoveries.id, discoveryId))
      .returning();
    return this.toDiscovery(row!, access.access, access.canManage);
  }

  async participants(discoveryId: string, userId: string): Promise<DiscoveryParticipant[]> {
    const access = await this.require(discoveryId, userId);
    const rows = await this.db
      .select({
        discoveryId: discoveryParticipants.discoveryId,
        userId: users.id,
        name: users.name,
        githubLogin: users.githubLogin,
        avatarUrl: users.avatarUrl,
        email: users.email,
        role: discoveryParticipants.role,
        invitedBy: discoveryParticipants.invitedBy,
        createdAt: discoveryParticipants.createdAt,
      })
      .from(discoveryParticipants)
      .innerJoin(users, eq(users.id, discoveryParticipants.userId))
      .where(eq(discoveryParticipants.discoveryId, access.discovery.id))
      .orderBy(users.name);
    return rows.map((row) => ({
      ...row,
      email: access.canManage ? row.email : null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /**
   * Directly adds someone who is already in the organization, including a collaborator.
   * Invitation-by-email/link is a later product flow; this backend primitive keeps access explicit.
   */
  async addParticipant(
    discoveryId: string,
    userId: string,
    participantUserId: string,
    role: 'owner' | 'participant',
  ): Promise<void> {
    const access = await this.requireManage(discoveryId, userId);
    if (access.discovery.status === 'graduated')
      throw conflict('A graduated discovery cannot gain participants.');
    const member = await this.orgRole(access.discovery.orgId, participantUserId);
    if (!member) throw notFound('Organization member not found');
    if (role === 'participant') {
      const [existing] = await this.db
        .select()
        .from(discoveryParticipants)
        .where(
          and(
            eq(discoveryParticipants.discoveryId, discoveryId),
            eq(discoveryParticipants.userId, participantUserId),
          ),
        );
      if (existing?.role === 'owner') {
        const otherOwners = await this.db
          .select()
          .from(discoveryParticipants)
          .where(
            and(
              eq(discoveryParticipants.discoveryId, discoveryId),
              eq(discoveryParticipants.role, 'owner'),
              ne(discoveryParticipants.userId, participantUserId),
            ),
          );
        if (otherOwners.length === 0) throw conflict('A discovery needs at least one owner');
      }
    }
    await this.db
      .insert(discoveryParticipants)
      .values({ discoveryId, userId: participantUserId, role, invitedBy: userId })
      .onConflictDoUpdate({
        target: [discoveryParticipants.discoveryId, discoveryParticipants.userId],
        set: { role, invitedBy: userId },
      });
  }

  async removeParticipant(
    discoveryId: string,
    userId: string,
    participantUserId: string,
  ): Promise<void> {
    const access = await this.require(discoveryId, userId);
    if (participantUserId !== userId && !access.canManage)
      throw forbidden(
        'Only a discovery owner or an organization administrator can remove participants.',
      );
    const [participant] = await this.db
      .select()
      .from(discoveryParticipants)
      .where(
        and(
          eq(discoveryParticipants.discoveryId, access.discovery.id),
          eq(discoveryParticipants.userId, participantUserId),
        ),
      );
    if (!participant) throw notFound('Participant not found');
    if (participant.role === 'owner') {
      const owners = await this.db
        .select()
        .from(discoveryParticipants)
        .where(
          and(
            eq(discoveryParticipants.discoveryId, access.discovery.id),
            eq(discoveryParticipants.role, 'owner'),
            ne(discoveryParticipants.userId, participantUserId),
          ),
        );
      if (owners.length === 0) throw conflict('A discovery needs at least one owner');
    }
    await this.db
      .delete(discoveryParticipants)
      .where(
        and(
          eq(discoveryParticipants.discoveryId, access.discovery.id),
          eq(discoveryParticipants.userId, participantUserId),
        ),
      );
  }

  private toQuestion(row: typeof discoveryQuestions.$inferSelect): DiscoveryQuestion {
    return {
      id: row.id,
      discoveryId: row.discoveryId,
      title: row.title,
      body: row.body,
      status: row.status,
      answer: row.answer,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
    };
  }

  private requireActive(access: Access): void {
    if (access.discovery.status !== 'active')
      throw conflict('Only an active discovery can change its research artifacts.');
  }

  async listQuestions(discoveryId: string, userId: string): Promise<DiscoveryQuestion[]> {
    const access = await this.require(discoveryId, userId);
    const rows = await this.db
      .select()
      .from(discoveryQuestions)
      .where(eq(discoveryQuestions.discoveryId, access.discovery.id))
      .orderBy(discoveryQuestions.createdAt);
    return rows.map((row) => this.toQuestion(row));
  }

  async createQuestion(
    discoveryId: string,
    userId: string,
    input: { title: string; body: string },
  ): Promise<DiscoveryQuestion> {
    const access = await this.require(discoveryId, userId);
    this.requireActive(access);
    const [row] = await this.db
      .insert(discoveryQuestions)
      .values({ discoveryId: access.discovery.id, ...input, createdBy: userId })
      .returning();
    return this.toQuestion(row!);
  }

  private async questionAccess(questionId: string, userId: string) {
    const [question] = /^[0-9a-f-]{36}$/i.test(questionId)
      ? await this.db.select().from(discoveryQuestions).where(eq(discoveryQuestions.id, questionId))
      : [];
    if (!question) throw notFound('Question not found');
    const access = await this.require(question.discoveryId, userId);
    return { question, access };
  }

  async updateQuestion(
    questionId: string,
    userId: string,
    patch: { title?: string | undefined; body?: string | undefined },
  ): Promise<DiscoveryQuestion> {
    const { question, access } = await this.questionAccess(questionId, userId);
    this.requireActive(access);
    if (question.status !== 'open') throw conflict('Only an open question can be edited.');
    const [row] = await this.db
      .update(discoveryQuestions)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(discoveryQuestions.id, question.id))
      .returning();
    return this.toQuestion(row!);
  }

  async answerQuestion(
    questionId: string,
    userId: string,
    answer: string,
  ): Promise<DiscoveryQuestion> {
    const { question, access } = await this.questionAccess(questionId, userId);
    this.requireActive(access);
    if (question.status === 'abandoned')
      throw conflict('An abandoned question cannot be answered.');
    const [row] = await this.db
      .update(discoveryQuestions)
      .set({ status: 'answered', answer, updatedAt: new Date(), resolvedAt: new Date() })
      .where(eq(discoveryQuestions.id, question.id))
      .returning();
    return this.toQuestion(row!);
  }

  async abandonQuestion(questionId: string, userId: string): Promise<DiscoveryQuestion> {
    const { question, access } = await this.questionAccess(questionId, userId);
    this.requireActive(access);
    if (question.status === 'abandoned') return this.toQuestion(question);
    const [row] = await this.db
      .update(discoveryQuestions)
      .set({
        status: 'abandoned',
        updatedAt: new Date(),
        resolvedAt: question.resolvedAt ?? new Date(),
      })
      .where(eq(discoveryQuestions.id, question.id))
      .returning();
    return this.toQuestion(row!);
  }

  async reopenQuestion(questionId: string, userId: string): Promise<DiscoveryQuestion> {
    const { question, access } = await this.questionAccess(questionId, userId);
    this.requireActive(access);
    if (question.status === 'open') return this.toQuestion(question);
    // Reopening an abandoned question restores the answer it already had: abandonment pauses
    // consideration; it must not erase the evidence or resolution that preceded it.
    const restoreAnswered = question.answer !== null;
    const [row] = await this.db
      .update(discoveryQuestions)
      .set({
        status: restoreAnswered ? 'answered' : 'open',
        updatedAt: new Date(),
        resolvedAt: restoreAnswered ? (question.resolvedAt ?? new Date()) : null,
      })
      .where(eq(discoveryQuestions.id, question.id))
      .returning();
    return this.toQuestion(row!);
  }

  private toDecision(row: typeof discoveryDecisions.$inferSelect): DiscoveryDecision {
    return {
      id: row.id,
      discoveryId: row.discoveryId,
      title: row.title,
      body: row.body,
      status: row.status,
      outcome: row.outcome,
      supersededReason: row.supersededReason,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      supersededAt: row.supersededAt?.toISOString() ?? null,
    };
  }

  async listDecisions(discoveryId: string, userId: string): Promise<DiscoveryDecision[]> {
    const access = await this.require(discoveryId, userId);
    const rows = await this.db
      .select()
      .from(discoveryDecisions)
      .where(eq(discoveryDecisions.discoveryId, access.discovery.id))
      .orderBy(discoveryDecisions.createdAt);
    return rows.map((row) => this.toDecision(row));
  }

  async createDecision(
    discoveryId: string,
    userId: string,
    input: { title: string; body: string },
  ): Promise<DiscoveryDecision> {
    const access = await this.require(discoveryId, userId);
    this.requireActive(access);
    const [row] = await this.db
      .insert(discoveryDecisions)
      .values({ discoveryId: access.discovery.id, ...input, createdBy: userId })
      .returning();
    return this.toDecision(row!);
  }

  private async decisionAccess(decisionId: string, userId: string) {
    const [decision] = /^[0-9a-f-]{36}$/i.test(decisionId)
      ? await this.db.select().from(discoveryDecisions).where(eq(discoveryDecisions.id, decisionId))
      : [];
    if (!decision) throw notFound('Decision not found');
    const access = await this.require(decision.discoveryId, userId);
    return { decision, access };
  }

  async updateDecision(
    decisionId: string,
    userId: string,
    patch: { title?: string | undefined; body?: string | undefined },
  ): Promise<DiscoveryDecision> {
    const { decision, access } = await this.decisionAccess(decisionId, userId);
    this.requireActive(access);
    if (decision.status !== 'proposed') throw conflict('Only a proposed decision can be edited.');
    const [row] = await this.db
      .update(discoveryDecisions)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(discoveryDecisions.id, decision.id))
      .returning();
    return this.toDecision(row!);
  }

  private async resolveDecision(
    decisionId: string,
    userId: string,
    status: 'decided' | 'rejected' | 'superseded',
    resolution: string,
  ): Promise<DiscoveryDecision> {
    const { decision, access } = await this.decisionAccess(decisionId, userId);
    this.requireActive(access);
    if (
      decision.status !== 'proposed' &&
      !(decision.status === 'decided' && status === 'superseded')
    )
      throw conflict(
        'Only a proposed decision can be resolved; only a decided one can be superseded.',
      );
    const [row] = await this.db
      .update(discoveryDecisions)
      .set({
        status,
        ...(status === 'superseded'
          ? { supersededReason: resolution, supersededAt: new Date() }
          : { outcome: resolution, supersededReason: null, resolvedAt: new Date() }),
        updatedAt: new Date(),
      })
      .where(eq(discoveryDecisions.id, decision.id))
      .returning();
    return this.toDecision(row!);
  }

  decideDecision(decisionId: string, userId: string, resolution: string) {
    return this.resolveDecision(decisionId, userId, 'decided', resolution);
  }

  rejectDecision(decisionId: string, userId: string, resolution: string) {
    return this.resolveDecision(decisionId, userId, 'rejected', resolution);
  }

  supersedeDecision(decisionId: string, userId: string, resolution: string) {
    return this.resolveDecision(decisionId, userId, 'superseded', resolution);
  }

  private toExperimentProposal(
    row: typeof discoveryExperimentProposals.$inferSelect,
  ): DiscoveryExperimentProposal {
    return {
      id: row.id,
      discoveryId: row.discoveryId,
      title: row.title,
      hypothesis: row.hypothesis,
      method: row.method,
      status: row.status,
      review: row.review,
      outcome: row.outcome,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      reviewedAt: row.reviewedAt?.toISOString() ?? null,
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
    };
  }

  async listExperimentProposals(
    discoveryId: string,
    userId: string,
  ): Promise<DiscoveryExperimentProposal[]> {
    const access = await this.require(discoveryId, userId);
    const rows = await this.db
      .select()
      .from(discoveryExperimentProposals)
      .where(eq(discoveryExperimentProposals.discoveryId, access.discovery.id))
      .orderBy(discoveryExperimentProposals.createdAt);
    return rows.map((row) => this.toExperimentProposal(row));
  }

  async createExperimentProposal(
    discoveryId: string,
    userId: string,
    input: { title: string; hypothesis: string; method: string },
  ): Promise<DiscoveryExperimentProposal> {
    const access = await this.require(discoveryId, userId);
    this.requireActive(access);
    const [row] = await this.db
      .insert(discoveryExperimentProposals)
      .values({ discoveryId: access.discovery.id, ...input, createdBy: userId })
      .returning();
    return this.toExperimentProposal(row!);
  }

  private async experimentProposalAccess(proposalId: string, userId: string) {
    const [proposal] = /^[0-9a-f-]{36}$/i.test(proposalId)
      ? await this.db
          .select()
          .from(discoveryExperimentProposals)
          .where(eq(discoveryExperimentProposals.id, proposalId))
      : [];
    if (!proposal) throw notFound('Experiment proposal not found');
    const access = await this.require(proposal.discoveryId, userId);
    return { proposal, access };
  }

  async updateExperimentProposal(
    proposalId: string,
    userId: string,
    patch: {
      title?: string | undefined;
      hypothesis?: string | undefined;
      method?: string | undefined;
    },
  ): Promise<DiscoveryExperimentProposal> {
    const { proposal, access } = await this.experimentProposalAccess(proposalId, userId);
    this.requireActive(access);
    if (proposal.status !== 'proposed') throw conflict('Only a proposed experiment can be edited.');
    const [row] = await this.db
      .update(discoveryExperimentProposals)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(discoveryExperimentProposals.id, proposal.id))
      .returning();
    return this.toExperimentProposal(row!);
  }

  private async resolveExperimentProposal(
    proposalId: string,
    userId: string,
    status: 'accepted' | 'rejected' | 'completed' | 'abandoned',
    resolution: string,
  ): Promise<DiscoveryExperimentProposal> {
    const { proposal, access } = await this.experimentProposalAccess(proposalId, userId);
    this.requireActive(access);
    const allowed =
      (proposal.status === 'proposed' &&
        (status === 'accepted' || status === 'rejected' || status === 'abandoned')) ||
      (proposal.status === 'accepted' && (status === 'completed' || status === 'abandoned'));
    if (!allowed) throw conflict('That experiment proposal cannot transition to this state.');
    const [row] = await this.db
      .update(discoveryExperimentProposals)
      .set({
        status,
        ...(status === 'accepted' || status === 'rejected'
          ? { review: resolution, reviewedAt: new Date() }
          : { outcome: resolution, resolvedAt: new Date() }),
        updatedAt: new Date(),
      })
      .where(eq(discoveryExperimentProposals.id, proposal.id))
      .returning();
    return this.toExperimentProposal(row!);
  }

  acceptExperimentProposal(proposalId: string, userId: string, resolution: string) {
    return this.resolveExperimentProposal(proposalId, userId, 'accepted', resolution);
  }

  rejectExperimentProposal(proposalId: string, userId: string, resolution: string) {
    return this.resolveExperimentProposal(proposalId, userId, 'rejected', resolution);
  }

  completeExperimentProposal(proposalId: string, userId: string, resolution: string) {
    return this.resolveExperimentProposal(proposalId, userId, 'completed', resolution);
  }

  abandonExperimentProposal(proposalId: string, userId: string, resolution: string) {
    return this.resolveExperimentProposal(proposalId, userId, 'abandoned', resolution);
  }

  /** Every active AI teammate configured in the discovery's brainwaves workspace. */
  async brainwavesAgents(
    discoveryId: string,
    userId: string,
  ): Promise<{ id: string; name: string; instructions: string; ownerId: string }[]> {
    const access = await this.require(discoveryId, userId);
    const rows = await this.db
      .select({
        id: aiAgents.userId,
        name: users.name,
        instructions: aiAgents.instructions,
        ownerId: aiAgents.createdBy,
      })
      .from(aiAgents)
      .innerJoin(users, eq(users.id, aiAgents.userId))
      .where(
        and(
          eq(aiAgents.workspaceId, access.discovery.brainwavesWorkspaceId),
          isNull(aiAgents.archivedAt),
        ),
      );
    return rows.flatMap((r) => (r.ownerId ? [{ ...r, ownerId: r.ownerId }] : []));
  }

  /** An approval request per mentioned teammate the author does not own; deduped while pending. */
  async requestAgents(
    discoveryId: string,
    messageId: string,
    requesterId: string,
    agents: { id: string; ownerId: string }[],
  ): Promise<void> {
    for (const agent of agents) {
      const [existing] = await this.db
        .select({ id: discoveryAgentRequests.id })
        .from(discoveryAgentRequests)
        .where(
          and(
            eq(discoveryAgentRequests.messageId, messageId),
            eq(discoveryAgentRequests.agentUserId, agent.id),
            eq(discoveryAgentRequests.status, 'pending'),
          ),
        )
        .limit(1);
      if (existing) continue;
      await this.db.insert(discoveryAgentRequests).values({
        discoveryId,
        messageId,
        requesterId,
        agentUserId: agent.id,
        ownerId: agent.ownerId,
      });
    }
  }

  /** Requests the caller must answer (owns the teammate) or is waiting on (asked). */
  async agentRequests(discoveryId: string, userId: string): Promise<DiscoveryAgentRequest[]> {
    await this.require(discoveryId, userId);
    const owners = alias(users, 'owners');
    const rows = await this.db
      .select({
        id: discoveryAgentRequests.id,
        discoveryId: discoveryAgentRequests.discoveryId,
        status: discoveryAgentRequests.status,
        ownerId: discoveryAgentRequests.ownerId,
        createdAt: discoveryAgentRequests.createdAt,
        agentName: users.name,
        requesterName: owners.name,
      })
      .from(discoveryAgentRequests)
      .innerJoin(users, eq(users.id, discoveryAgentRequests.agentUserId))
      .innerJoin(owners, eq(owners.id, discoveryAgentRequests.requesterId))
      .where(
        and(
          eq(discoveryAgentRequests.discoveryId, discoveryId),
          or(
            eq(discoveryAgentRequests.ownerId, userId),
            eq(discoveryAgentRequests.requesterId, userId),
          ),
        ),
      )
      .orderBy(desc(discoveryAgentRequests.createdAt));
    return rows.map((r) => ({
      id: r.id,
      discoveryId: r.discoveryId,
      status: r.status as DiscoveryAgentRequest['status'],
      agentName: r.agentName,
      requesterName: r.requesterName,
      mine: r.ownerId === userId,
      createdAt: r.createdAt!.toISOString(),
    }));
  }

  /** The owner answers: approval returns what dispatch needs; decline just closes. */
  async answerAgentRequest(
    requestId: string,
    ownerId: string,
    approve: boolean,
  ): Promise<{
    discoveryId: string;
    agentUserId: string;
    requesterName: string;
    mentionText: string;
  } | null> {
    const [row] = await this.db
      .select()
      .from(discoveryAgentRequests)
      .where(eq(discoveryAgentRequests.id, requestId));
    if (!row || row.ownerId !== ownerId) throw notFound('Request not found');
    if (row.status !== 'pending') throw conflict('This request was already answered.');
    await this.db
      .update(discoveryAgentRequests)
      .set({ status: approve ? 'approved' : 'declined', answeredAt: new Date() })
      .where(eq(discoveryAgentRequests.id, row.id));
    if (!approve) return null;
    const [message] = await this.db
      .select({ body: discoveryMessages.body })
      .from(discoveryMessages)
      .where(eq(discoveryMessages.id, row.messageId));
    const [requesterUser] = await this.db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, row.requesterId));
    return {
      discoveryId: row.discoveryId,
      agentUserId: row.agentUserId,
      requesterName: requesterUser?.name ?? 'A teammate',
      mentionText: message?.body ?? '',
    };
  }

  /** One continuous planning presence per (discovery, agent), reused across mentions. */
  async planningSession(
    discoveryId: string,
    sponsorId: string,
    agent: { id: string; name: string },
  ): Promise<string> {
    const access = await this.require(discoveryId, sponsorId);
    const [existing] = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.discoveryId, discoveryId),
          eq(sessions.kind, 'planning'),
          eq(sessions.agentUserId, agent.id),
          eq(sessions.status, 'active'),
        ),
      )
      .limit(1);
    if (existing) return existing.id;
    const [project] = await this.db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.workspaceId, access.discovery.brainwavesWorkspaceId),
          eq(projects.isDefault, true),
        ),
      )
      .limit(1);
    if (!project) throw notFound('The brainwaves workspace has no default project.');
    const [row] = await this.db
      .insert(sessions)
      .values({
        workspaceId: access.discovery.brainwavesWorkspaceId,
        projectId: project.id,
        discoveryId,
        kind: 'planning',
        agentUserId: agent.id,
        title: `Discovery — ${access.discovery.title} — ${agent.name}`,
        branch: null,
        createdBy: sponsorId,
      })
      .returning();
    return row!.id;
  }

  /** The fixed context a discovery critique agent receives: notes, artifacts, and recent conversation. */
  async planningContext(discoveryId: string, windowSize = 50): Promise<string> {
    const [note] = await this.db
      .select({ body: discoveryNoteRevisions.body })
      .from(discoveryNoteRevisions)
      .where(eq(discoveryNoteRevisions.discoveryId, discoveryId))
      .orderBy(desc(discoveryNoteRevisions.revision))
      .limit(1);
    const messages = await this.db
      .select({
        name: users.name,
        body: discoveryMessages.body,
        createdAt: discoveryMessages.createdAt,
      })
      .from(discoveryMessages)
      .innerJoin(users, eq(users.id, discoveryMessages.userId))
      .where(eq(discoveryMessages.discoveryId, discoveryId))
      .orderBy(desc(discoveryMessages.createdAt))
      .limit(windowSize);
    const questions = await this.db
      .select()
      .from(discoveryQuestions)
      .where(eq(discoveryQuestions.discoveryId, discoveryId))
      .orderBy(desc(discoveryQuestions.createdAt))
      .limit(20);
    const decisions = await this.db
      .select()
      .from(discoveryDecisions)
      .where(eq(discoveryDecisions.discoveryId, discoveryId))
      .orderBy(desc(discoveryDecisions.createdAt))
      .limit(20);
    const experiments = await this.db
      .select()
      .from(discoveryExperimentProposals)
      .where(eq(discoveryExperimentProposals.discoveryId, discoveryId))
      .orderBy(desc(discoveryExperimentProposals.createdAt))
      .limit(20);
    const parts: string[] = [];
    if (note?.body)
      parts.push(`## The discovery's current notes

${note.body}`);
    if (questions.length)
      parts.push(
        `## Research questions

${questions.map((q) => `- [${q.status}] ${q.title}${q.answer ? ` — ${q.answer}` : ''}`).join('\n')}`,
      );
    if (decisions.length)
      parts.push(
        `## Decisions

${decisions.map((d) => `- [${d.status}] ${d.title}${d.outcome ? ` — ${d.outcome}` : ''}`).join('\n')}`,
      );
    if (experiments.length)
      parts.push(
        `## Experiment proposals

${experiments.map((e) => `- [${e.status}] ${e.title}: ${e.method}`).join('\n')}`,
      );
    if (messages.length)
      parts.push(
        `## The recent discovery conversation

${messages
  .reverse()
  .map((m) => `${m.name}: ${m.body}`)
  .join('\n\n')}`,
      );
    return parts.join('\n\n---\n\n');
  }

  async listMessages(
    discoveryId: string,
    userId: string,
    limit = 100,
  ): Promise<DiscoveryMessage[]> {
    const access = await this.require(discoveryId, userId);
    const rows = await this.db
      .select({
        id: discoveryMessages.id,
        discoveryId: discoveryMessages.discoveryId,
        userId: users.id,
        name: users.name,
        avatarUrl: users.avatarUrl,
        body: discoveryMessages.body,
        createdAt: discoveryMessages.createdAt,
      })
      .from(discoveryMessages)
      .innerJoin(users, eq(users.id, discoveryMessages.userId))
      .where(eq(discoveryMessages.discoveryId, access.discovery.id))
      .orderBy(desc(discoveryMessages.createdAt))
      .limit(limit);
    return rows.reverse().map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  }

  async postMessage(
    discoveryId: string,
    userId: string,
    body: string,
    opts: { skipAccessCheck?: boolean } = {},
  ): Promise<DiscoveryMessage> {
    const access = opts.skipAccessCheck
      ? {
          discovery: (
            await this.db.select().from(discoveries).where(eq(discoveries.id, discoveryId))
          )[0]!,
        }
      : await this.require(discoveryId, userId);
    if (!access.discovery) throw notFound('Discovery not found');
    if (access.discovery.status !== 'active')
      throw conflict('Only an active discovery can continue its conversation.');
    const [row] = await this.db
      .insert(discoveryMessages)
      .values({ discoveryId: access.discovery.id, userId, body })
      .returning();
    const [author] = await this.db.select().from(users).where(eq(users.id, userId));
    return {
      id: row!.id,
      discoveryId: row!.discoveryId,
      userId,
      name: author!.name,
      avatarUrl: author!.avatarUrl,
      body: row!.body,
      createdAt: row!.createdAt.toISOString(),
    };
  }

  async getNote(discoveryId: string, userId: string): Promise<DiscoveryNote> {
    const access = await this.require(discoveryId, userId);
    const [row] = await this.db
      .select({ revision: discoveryNoteRevisions, authorName: users.name })
      .from(discoveryNoteRevisions)
      .leftJoin(users, eq(users.id, discoveryNoteRevisions.authorUserId))
      .where(eq(discoveryNoteRevisions.discoveryId, access.discovery.id))
      .orderBy(desc(discoveryNoteRevisions.revision))
      .limit(1);
    if (!row)
      return {
        discoveryId,
        revision: 0,
        body: '',
        authorUserId: null,
        authorName: null,
        updatedAt: null,
      };
    return {
      discoveryId,
      revision: row.revision.revision,
      body: row.revision.body,
      authorUserId: row.revision.authorUserId,
      authorName: row.authorName,
      updatedAt: row.revision.createdAt.toISOString(),
    };
  }

  async saveNote(
    discoveryId: string,
    userId: string,
    baseRevision: number,
    body: string,
  ): Promise<DiscoveryNote> {
    const access = await this.require(discoveryId, userId);
    if (access.discovery.status !== 'active')
      throw conflict('Only an active discovery can change its notes.');
    const row = await this.db.transaction(async (tx) => {
      // Locking the discovery row serializes note saves; the unique revision constraint is the final guard.
      await tx
        .select({ id: discoveries.id })
        .from(discoveries)
        .where(eq(discoveries.id, access.discovery.id))
        .for('update');
      const [latest] = await tx
        .select()
        .from(discoveryNoteRevisions)
        .where(eq(discoveryNoteRevisions.discoveryId, access.discovery.id))
        .orderBy(desc(discoveryNoteRevisions.revision))
        .limit(1);
      const current = latest?.revision ?? 0;
      if (baseRevision !== current)
        throw conflict(`The discovery notes are at revision ${current}; refresh before saving.`);
      const [inserted] = await tx
        .insert(discoveryNoteRevisions)
        .values({
          discoveryId: access.discovery.id,
          revision: current + 1,
          body,
          authorUserId: userId,
        })
        .returning();
      return inserted!;
    });
    const [author] = await this.db.select().from(users).where(eq(users.id, userId));
    return {
      discoveryId,
      revision: row.revision,
      body: row.body,
      authorUserId: row.authorUserId,
      authorName: author?.name ?? null,
      updatedAt: row.createdAt.toISOString(),
    };
  }
}
