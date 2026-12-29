import {
  canAdministerOrg,
  isFullOrgRole,
  type CreateDiscovery,
  type Discovery,
  type DiscoveryAccess,
  type DiscoveryParticipant,
  type DiscoveryMessage,
  type DiscoveryNote,
  type DiscoveryQuestion,
  type DiscoveryDecision,
  type DiscoveryExperimentProposal,
  type OrgRole,
  type UpdateDiscovery,
} from '@kovan/shared';
import { and, desc, eq, ne } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/client.js';
import {
  discoveries,
  discoveryParticipants,
  discoveryMessages,
  discoveryNoteRevisions,
  discoveryQuestions,
  discoveryDecisions,
  discoveryExperimentProposals,
  orgMembers,
  orgs,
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

  async postMessage(discoveryId: string, userId: string, body: string): Promise<DiscoveryMessage> {
    const access = await this.require(discoveryId, userId);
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
