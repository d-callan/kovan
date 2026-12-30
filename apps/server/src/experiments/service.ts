import {
  canAdministerOrg,
  isFullOrgRole,
  type CreateExperiment,
  type Experiment,
  type ExperimentAccess,
  type ExperimentAgentRequest,
  type ExperimentAgentRequestInboxItem,
  type ExperimentAgentExecutionInboxItem,
  type ExperimentExecutionStatus,
  type ExperimentRepositoryView,
  experimentRepositoryView,
  type ExperimentMessage,
  type ExperimentParticipant,
  type OrgRole,
  type UpdateExperiment,
} from '@kovan/shared';
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client.js';
import {
  aiAgents,
  machineRunQueue,
  machineRuns,
  machines,
  experimentAgentRequests,
  experimentMessages,
  experimentParticipants,
  experiments,
  orgMembers,
  orgs,
  projects,
  tasks as sessions,
  users,
  workspaces,
} from '../db/schema.js';
import { conflict, forbidden, notFound } from '../errors.js';
import { actingPrincipal } from '../scope.js';
import { clearQueuedMachineRuns } from '../machineRunQueue.js';
import { machineRunLeaseActive } from '../machines.js';

type ExperimentRow = typeof experiments.$inferSelect;
type ParticipantRow = typeof experimentParticipants.$inferSelect;

interface Access {
  experiment: ExperimentRow;
  orgRole: OrgRole;
  participant: ParticipantRow | null;
  access: ExperimentAccess;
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
  return base || 'experiment';
};

/**
 * Experiment authorization mirrors project authorization without workspace containment:
 * full organization members are implicit, while organization collaborators need explicit participation.
 * The experiment directory itself is intentionally free-form; Kovan does not model its contents.
 */
export class Experiments {
  constructor(private readonly db: Db) {}

  async orgRole(orgId: string, userId: string): Promise<OrgRole | null> {
    const [row] = await this.db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)));
    return row?.role ?? null;
  }

  private toExperiment(
    row: ExperimentRow,
    access: ExperimentAccess,
    canManage: boolean,
  ): Experiment {
    return {
      id: row.id,
      orgId: row.orgId,
      experimentsWorkspaceId: row.experimentsWorkspaceId,
      directory: row.directory,
      title: row.title,
      summary: row.summary,
      status: row.status,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      archivedAt: row.archivedAt?.toISOString() ?? null,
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

  /** A caller's access to one experiment, or null when it may not be revealed. */
  async access(experimentId: string, userId: string): Promise<Access | null> {
    const [experiment] = /^[0-9a-f-]{36}$/i.test(experimentId)
      ? await this.db.select().from(experiments).where(eq(experiments.id, experimentId))
      : [];
    if (!experiment) return null;
    const principal = await actingPrincipal(this.db, userId);
    if (!principal) return null;
    // Experiments are organization-scoped. A workspace-contained credential cannot widen itself into them.
    if (principal.workspaceId) return null;
    if (principal.orgId && principal.orgId !== experiment.orgId) return null;
    const orgRole = await this.orgRole(experiment.orgId, principal.id);
    if (!orgRole) return null;
    const [participant] = await this.db
      .select()
      .from(experimentParticipants)
      .where(
        and(
          eq(experimentParticipants.experimentId, experiment.id),
          eq(experimentParticipants.userId, principal.id),
        ),
      );
    const shaped = this.shape(participant ?? null, orgRole);
    if (!shaped) return null;
    return { experiment, orgRole, participant: participant ?? null, ...shaped };
  }

  async require(experimentId: string, userId: string): Promise<Access> {
    const access = await this.access(experimentId, userId);
    if (!access) throw notFound('Experiment not found');
    return access;
  }

  async requireManage(experimentId: string, userId: string): Promise<Access> {
    const access = await this.require(experimentId, userId);
    if (!access.canManage)
      throw forbidden('Only an experiment owner or an organization administrator can manage it.');
    return access;
  }

  async list(orgId: string, userId: string): Promise<Experiment[]> {
    const principal = await actingPrincipal(this.db, userId);
    if (!principal || principal.workspaceId || (principal.orgId && principal.orgId !== orgId))
      throw notFound('Organization not found');
    const role = await this.orgRole(orgId, principal.id);
    if (!role) throw notFound('Organization not found');
    const rows = await this.db
      .select({ experiment: experiments, participant: experimentParticipants })
      .from(experiments)
      .leftJoin(
        experimentParticipants,
        and(
          eq(experimentParticipants.experimentId, experiments.id),
          eq(experimentParticipants.userId, principal.id),
        ),
      )
      .where(eq(experiments.orgId, orgId))
      .orderBy(desc(experiments.createdAt));
    return rows.flatMap(({ experiment, participant }) => {
      const shaped = this.shape(participant, role);
      return shaped ? [this.toExperiment(experiment, shaped.access, shaped.canManage)] : [];
    });
  }

  async get(experimentId: string, userId: string): Promise<Experiment> {
    const access = await this.require(experimentId, userId);
    return this.toExperiment(access.experiment, access.access, access.canManage);
  }

  /** Opens a free-form experiment. The experiments repository is the feature switch and eventual file substrate. */
  async create(orgId: string, userId: string, input: CreateExperiment): Promise<Experiment> {
    const principal = await actingPrincipal(this.db, userId);
    if (!principal || principal.workspaceId || (principal.orgId && principal.orgId !== orgId))
      throw notFound('Organization not found');
    const role = await this.orgRole(orgId, principal.id);
    if (!role) throw notFound('Organization not found');
    if (!isFullOrgRole(role))
      throw forbidden('Only full organization members can start experiments.');
    const [org] = await this.db.select().from(orgs).where(eq(orgs.id, orgId));
    if (!org?.experimentsWorkspaceId)
      throw conflict('Configure an experiments repository before starting experiments.');
    const id = randomUUID();
    const directory = `${slug(input.title)}-${id.slice(0, 8)}`;
    const row = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(experiments)
        .values({
          id,
          orgId,
          experimentsWorkspaceId: org.experimentsWorkspaceId!,
          directory,
          title: input.title,
          summary: input.summary,
          createdBy: principal.id,
        })
        .returning();
      await tx.insert(experimentParticipants).values({
        experimentId: id,
        userId: principal.id,
        role: 'owner',
      });
      return inserted!;
    });
    return this.toExperiment(row, 'owner', true);
  }

  async update(experimentId: string, userId: string, patch: UpdateExperiment): Promise<Experiment> {
    const access = await this.requireManage(experimentId, userId);
    const [row] = await this.db
      .update(experiments)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(experiments.id, experimentId))
      .returning();
    return this.toExperiment(row!, access.access, access.canManage);
  }

  async archive(experimentId: string, userId: string): Promise<Experiment> {
    const access = await this.requireManage(experimentId, userId);
    if (access.experiment.status === 'archived')
      return this.toExperiment(access.experiment, access.access, access.canManage);
    const [row] = await this.db
      .update(experiments)
      .set({ status: 'archived', archivedAt: new Date(), updatedAt: new Date() })
      .where(eq(experiments.id, experimentId))
      .returning();
    return this.toExperiment(row!, access.access, access.canManage);
  }

  async reopen(experimentId: string, userId: string): Promise<Experiment> {
    const access = await this.requireManage(experimentId, userId);
    const [row] = await this.db
      .update(experiments)
      .set({ status: 'active', archivedAt: null, updatedAt: new Date() })
      .where(eq(experiments.id, experimentId))
      .returning();
    return this.toExperiment(row!, access.access, access.canManage);
  }

  async participants(experimentId: string, userId: string): Promise<ExperimentParticipant[]> {
    const access = await this.require(experimentId, userId);
    const rows = await this.db
      .select({
        experimentId: experimentParticipants.experimentId,
        userId: users.id,
        name: users.name,
        githubLogin: users.githubLogin,
        avatarUrl: users.avatarUrl,
        email: users.email,
        role: experimentParticipants.role,
        invitedBy: experimentParticipants.invitedBy,
        createdAt: experimentParticipants.createdAt,
      })
      .from(experimentParticipants)
      .innerJoin(users, eq(users.id, experimentParticipants.userId))
      .where(eq(experimentParticipants.experimentId, access.experiment.id))
      .orderBy(users.name);
    return rows.map((row) => ({
      ...row,
      email: access.canManage ? row.email : null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async addParticipant(
    experimentId: string,
    userId: string,
    participantUserId: string,
    role: 'owner' | 'participant',
  ): Promise<void> {
    const access = await this.requireManage(experimentId, userId);
    const targetRole = await this.orgRole(access.experiment.orgId, participantUserId);
    if (!targetRole) throw notFound('User not found in this organization');
    if (role === 'participant') {
      const [existing] = await this.db
        .select()
        .from(experimentParticipants)
        .where(
          and(
            eq(experimentParticipants.experimentId, experimentId),
            eq(experimentParticipants.userId, participantUserId),
          ),
        );
      if (existing?.role === 'owner') {
        const otherOwners = await this.db
          .select()
          .from(experimentParticipants)
          .where(
            and(
              eq(experimentParticipants.experimentId, experimentId),
              eq(experimentParticipants.role, 'owner'),
              ne(experimentParticipants.userId, participantUserId),
            ),
          );
        if (otherOwners.length === 0) throw conflict('An experiment needs at least one owner');
      }
    }
    await this.db
      .insert(experimentParticipants)
      .values({ experimentId, userId: participantUserId, role, invitedBy: userId })
      .onConflictDoUpdate({
        target: [experimentParticipants.experimentId, experimentParticipants.userId],
        set: { role, invitedBy: userId },
      });
  }

  async removeParticipant(
    experimentId: string,
    userId: string,
    participantUserId: string,
  ): Promise<void> {
    const access = await this.require(experimentId, userId);
    if (participantUserId !== userId && !access.canManage)
      throw forbidden(
        'Only an experiment owner or an organization administrator can remove participants.',
      );
    const [participant] = await this.db
      .select()
      .from(experimentParticipants)
      .where(
        and(
          eq(experimentParticipants.experimentId, experimentId),
          eq(experimentParticipants.userId, participantUserId),
        ),
      );
    if (!participant) throw notFound('Participant not found');
    if (participant.role === 'owner') {
      const owners = await this.db
        .select()
        .from(experimentParticipants)
        .where(
          and(
            eq(experimentParticipants.experimentId, experimentId),
            eq(experimentParticipants.role, 'owner'),
          ),
        );
      if (owners.length <= 1) throw conflict('An experiment needs at least one owner');
    }
    await this.db
      .delete(experimentParticipants)
      .where(
        and(
          eq(experimentParticipants.experimentId, experimentId),
          eq(experimentParticipants.userId, participantUserId),
        ),
      );
  }

  /** Every active AI teammate configured in the experiment's workspace. */
  async experimentAgents(
    experimentId: string,
    userId: string,
  ): Promise<{ id: string; name: string; instructions: string; ownerId: string }[]> {
    const access = await this.require(experimentId, userId);
    const rows = await this.db
      .select({
        id: aiAgents.userId,
        name: users.name,
        instructions: aiAgents.instructions,
        ownerId: aiAgents.createdBy,
      })
      .from(aiAgents)
      .innerJoin(users, eq(users.id, aiAgents.userId))
      .innerJoin(workspaces, eq(workspaces.id, aiAgents.workspaceId))
      .where(and(eq(workspaces.orgId, access.experiment.orgId), isNull(aiAgents.archivedAt)));
    return rows.flatMap((r) => (r.ownerId ? [{ ...r, ownerId: r.ownerId }] : []));
  }

  /** An approval request per mentioned teammate the author does not own; deduped while pending. */
  async requestAgents(
    experimentId: string,
    messageId: string,
    requesterId: string,
    agents: { id: string; ownerId: string }[],
  ): Promise<void> {
    for (const agent of agents) {
      const [existing] = await this.db
        .select({ id: experimentAgentRequests.id })
        .from(experimentAgentRequests)
        .where(
          and(
            eq(experimentAgentRequests.experimentId, experimentId),
            eq(experimentAgentRequests.agentUserId, agent.id),
            eq(experimentAgentRequests.status, 'pending'),
          ),
        )
        .limit(1);
      if (existing) continue;
      await this.db
        .insert(experimentAgentRequests)
        .values({
          experimentId,
          messageId,
          requesterId,
          agentUserId: agent.id,
          ownerId: agent.ownerId,
        })
        .onConflictDoNothing();
    }
  }

  /** Cancels one continuous agent presence. Experiment managers control the experiment; the machine owner can revoke their lent execution even without experiment access. */
  async cancelExecution(experimentId: string, userId: string, agentUserId: string): Promise<void> {
    const access = await this.access(experimentId, userId);
    const principal = await actingPrincipal(this.db, userId);
    if (!principal) throw notFound('Experiment execution not found');
    const experimentIdValue = access?.experiment.id ?? experimentId;
    const [session] = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.experimentId, experimentIdValue),
          eq(sessions.kind, 'planning'),
          eq(sessions.agentUserId, agentUserId),
          eq(sessions.status, 'active'),
        ),
      )
      .limit(1);
    if (!session) throw notFound('Experiment execution not found');
    const [run] = await this.db
      .select({ run: machineRuns, ownerId: machines.ownerId })
      .from(machineRuns)
      .innerJoin(machines, eq(machines.id, machineRuns.machineId))
      .where(
        and(
          eq(machineRuns.taskId, session.id),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .limit(1);
    if (!run) throw conflict('This experiment agent is not running.');
    const machineOwner = run.ownerId === principal.id;
    if (!access?.canManage && !machineOwner) throw notFound('Experiment execution not found');
    await clearQueuedMachineRuns(this.db, session.id);
    const now = new Date();
    const active = machineRunLeaseActive(run.run);
    const values =
      run.run.status === 'queued' || !active
        ? {
            status: 'cancelled' as const,
            endReason: 'cancelled',
            cancellationRequestedAt: now,
            endedAt: now,
            updatedAt: now,
          }
        : { cancellationRequestedAt: now, updatedAt: now };
    await this.db.update(machineRuns).set(values).where(eq(machineRuns.id, run.run.id));
  }

  /** Repository/branch inspection coordinates for the experiment's output. */
  async repositoryView(
    experimentId: string,
    userId: string,
  ): Promise<ExperimentRepositoryView | null> {
    const access = await this.require(experimentId, userId);
    const [workspace] = await this.db
      .select({ repoUrl: workspaces.repoUrl, defaultBranch: workspaces.defaultBranch })
      .from(workspaces)
      .where(eq(workspaces.id, access.experiment.experimentsWorkspaceId));
    if (!workspace?.repoUrl) return null;
    return experimentRepositoryView(
      workspace.repoUrl,
      workspace.defaultBranch,
      access.experiment.directory,
    );
  }

  /** Safe execution metadata for participants: run/queue/publication state without opening the contained task. */
  async executionStatus(experimentId: string, userId: string): Promise<ExperimentExecutionStatus> {
    await this.require(experimentId, userId);
    const rows = await this.db
      .select({
        taskId: sessions.id,
        agentUserId: sessions.agentUserId,
        agentName: users.name,
        publicationState: sessions.experimentPublicationState,
        publicationError: sessions.experimentPublicationError,
        publicationAt: sessions.experimentPublicationAt,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.agentUserId))
      .where(
        and(
          eq(sessions.experimentId, experimentId),
          eq(sessions.kind, 'planning'),
          eq(sessions.status, 'active'),
        ),
      )
      .orderBy(users.name);
    const agents = [] as ExperimentExecutionStatus['agents'];
    for (const row of rows) {
      if (!row.agentUserId) continue;
      const runs = await this.db
        .select()
        .from(machineRuns)
        .where(eq(machineRuns.taskId, row.taskId))
        .orderBy(desc(machineRuns.createdAt))
        .limit(5);
      const open = runs.find((run) => ['queued', 'claimed', 'running'].includes(run.status));
      const latest = runs[0] ?? null;
      const queued = await this.db
        .select({ id: machineRunQueue.id })
        .from(machineRunQueue)
        .where(eq(machineRunQueue.taskId, row.taskId));
      let machineName: string | null = null;
      if (open) {
        const [machine] = await this.db
          .select({ name: machines.name })
          .from(machines)
          .where(eq(machines.id, open.machineId));
        machineName = machine?.name ?? null;
      }
      agents.push({
        agentUserId: row.agentUserId,
        agentName: row.agentName,
        state: open ? (open.status as 'queued' | 'claimed' | 'running') : 'idle',
        queuedMentions: queued.length,
        machineName,
        lastRunStatus: latest?.status ?? null,
        lastError: latest?.error ? latest.error.slice(0, 300) : null,
        updatedAt: (open ?? latest)?.updatedAt?.toISOString() ?? null,
        publication: {
          state: row.publicationState ?? 'unknown',
          error: row.publicationError,
          at: row.publicationAt?.toISOString() ?? null,
        },
      });
    }
    return {
      state: agents.some((a) => a.state === 'running' || a.state === 'claimed')
        ? 'running'
        : agents.some((a) => a.state === 'queued' || a.queuedMentions > 0)
          ? 'queued'
          : 'idle',
      agents,
    };
  }

  /** Active experiment execution lent on this person's machines, even where they cannot read the experiment. */
  async lentExecutions(userId: string): Promise<ExperimentAgentExecutionInboxItem[]> {
    const principal = await actingPrincipal(this.db, userId);
    if (!principal) return [];
    const rows = await this.db
      .select({
        experimentId: experiments.id,
        experimentTitle: experiments.title,
        orgId: experiments.orgId,
        agentUserId: users.id,
        agentName: users.name,
        machineName: machines.name,
        state: machineRuns.status,
        updatedAt: machineRuns.updatedAt,
      })
      .from(machineRuns)
      .innerJoin(sessions, eq(sessions.id, machineRuns.taskId))
      .innerJoin(experiments, eq(experiments.id, sessions.experimentId))
      .innerJoin(users, eq(users.id, sessions.agentUserId))
      .innerJoin(machines, eq(machines.id, machineRuns.machineId))
      .where(
        and(
          eq(machines.ownerId, principal.id),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .orderBy(desc(machineRuns.updatedAt))
      .limit(50);
    return rows.map((row) => ({
      experimentId: row.experimentId,
      experimentTitle: row.experimentTitle,
      orgId: row.orgId,
      agentUserId: row.agentUserId,
      agentName: row.agentName,
      machineName: row.machineName,
      state: row.state as 'queued' | 'claimed' | 'running',
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  /** Pending requests owned by this person across experiments, even where they cannot read the experiment. */
  async inboxAgentRequests(userId: string): Promise<ExperimentAgentRequestInboxItem[]> {
    const requesters = alias(users, 'requesters');
    const rows = await this.db
      .select({
        id: experimentAgentRequests.id,
        experimentId: experimentAgentRequests.experimentId,
        status: experimentAgentRequests.status,
        createdAt: experimentAgentRequests.createdAt,
        agentName: users.name,
        requesterName: requesters.name,
        orgId: experiments.orgId,
        experimentTitle: experiments.title,
        mentionText: experimentMessages.body,
      })
      .from(experimentAgentRequests)
      .innerJoin(experiments, eq(experiments.id, experimentAgentRequests.experimentId))
      .innerJoin(users, eq(users.id, experimentAgentRequests.agentUserId))
      .innerJoin(requesters, eq(requesters.id, experimentAgentRequests.requesterId))
      .innerJoin(experimentMessages, eq(experimentMessages.id, experimentAgentRequests.messageId))
      .where(
        and(
          eq(experimentAgentRequests.ownerId, userId),
          eq(experimentAgentRequests.status, 'pending'),
        ),
      )
      .orderBy(desc(experimentAgentRequests.createdAt))
      .limit(50);
    return rows.map((r) => ({
      id: r.id,
      experimentId: r.experimentId,
      status: r.status as ExperimentAgentRequest['status'],
      agentName: r.agentName,
      requesterName: r.requesterName,
      mine: true,
      createdAt: r.createdAt!.toISOString(),
      orgId: r.orgId,
      experimentTitle: r.experimentTitle,
      mentionText: r.mentionText,
    }));
  }

  /** Requests the caller must answer (owns the teammate) or is waiting on (asked). */
  async agentRequests(experimentId: string, userId: string): Promise<ExperimentAgentRequest[]> {
    await this.require(experimentId, userId);
    const owners = alias(users, 'owners');
    const rows = await this.db
      .select({
        id: experimentAgentRequests.id,
        experimentId: experimentAgentRequests.experimentId,
        status: experimentAgentRequests.status,
        ownerId: experimentAgentRequests.ownerId,
        createdAt: experimentAgentRequests.createdAt,
        agentName: users.name,
        requesterName: owners.name,
      })
      .from(experimentAgentRequests)
      .innerJoin(users, eq(users.id, experimentAgentRequests.agentUserId))
      .innerJoin(owners, eq(owners.id, experimentAgentRequests.requesterId))
      .where(
        and(
          eq(experimentAgentRequests.experimentId, experimentId),
          or(
            eq(experimentAgentRequests.ownerId, userId),
            eq(experimentAgentRequests.requesterId, userId),
          ),
        ),
      )
      .orderBy(desc(experimentAgentRequests.createdAt));
    return rows.map((r) => ({
      id: r.id,
      experimentId: r.experimentId,
      status: r.status as ExperimentAgentRequest['status'],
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
    experimentId: string;
    agentUserId: string;
    requesterName: string;
    mentionText: string;
  } | null> {
    const [row] = await this.db
      .select()
      .from(experimentAgentRequests)
      .where(eq(experimentAgentRequests.id, requestId));
    if (!row || row.ownerId !== ownerId) throw notFound('Request not found');
    const [experiment] = await this.db
      .select({ orgId: experiments.orgId })
      .from(experiments)
      .where(eq(experiments.id, row.experimentId));
    const [membership] = experiment
      ? await this.db
          .select({ role: orgMembers.role })
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, experiment.orgId), eq(orgMembers.userId, ownerId)))
      : [];
    if (!membership) throw notFound('Request not found');
    if (row.status !== 'pending') throw conflict('This request was already answered.');
    await this.db
      .update(experimentAgentRequests)
      .set({ status: approve ? 'approved' : 'declined', answeredAt: new Date() })
      .where(eq(experimentAgentRequests.id, row.id));
    if (!approve) return null;
    const [message] = await this.db
      .select({ body: experimentMessages.body })
      .from(experimentMessages)
      .where(eq(experimentMessages.id, row.messageId));
    const [requesterUser] = await this.db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, row.requesterId));
    return {
      experimentId: row.experimentId,
      agentUserId: row.agentUserId,
      requesterName: requesterUser?.name ?? 'A teammate',
      mentionText: message?.body ?? '',
    };
  }

  /**
   * Internal execution metadata for an already-authorized dispatch. Agent owners do not need
   * independent experiment access to lend their persona after an explicit approval.
   */
  async executionTarget(experimentId: string): Promise<ExperimentRow> {
    const [experiment] = await this.db
      .select()
      .from(experiments)
      .where(eq(experiments.id, experimentId));
    if (!experiment) throw notFound('Experiment not found');
    return experiment;
  }

  /** One continuous planning/working presence per (experiment, agent), reused across mentions. */
  async planningSession(
    experimentId: string,
    sponsorId: string,
    agent: { id: string; name: string },
  ): Promise<string> {
    const experiment = await this.executionTarget(experimentId);
    const [existing] = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.experimentId, experimentId),
          eq(sessions.kind, 'planning'),
          eq(sessions.agentUserId, agent.id),
          eq(sessions.status, 'active'),
        ),
      )
      .limit(1);
    if (existing) return existing.id;
    // Execution containment is deliberately not the workspace's default project: that project
    // is the legacy workspace surface, while experiment access is organization-scoped.
    const internalName = 'Experiment execution (internal)';
    const project = await this.db.transaction(async (tx) => {
      // Concurrent mentions serialize creation of the workspace's one internal system project.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`experiment-system-project:${experiment.experimentsWorkspaceId}`}))`,
      );
      const [existingProject] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.workspaceId, experiment.experimentsWorkspaceId),
            eq(projects.isSystem, true),
          ),
        )
        .limit(1);
      if (existingProject) return existingProject;
      const [created] = await tx
        .insert(projects)
        .values({
          workspaceId: experiment.experimentsWorkspaceId,
          orgId: experiment.orgId,
          name: internalName,
          summary: 'Internal execution containment for free-form experiments.',
          mode: 'implementation',
          isDefault: false,
          isSystem: true,
          createdBy: sponsorId,
        })
        .returning({ id: projects.id });
      return created!;
    });
    const [row] = await this.db
      .insert(sessions)
      .values({
        workspaceId: experiment.experimentsWorkspaceId,
        projectId: project.id,
        experimentId,
        kind: 'planning',
        agentUserId: agent.id,
        title: `Experiment — ${experiment.title} — ${agent.name}`,
        branch: `experiment/${experiment.directory}`,
        createdBy: sponsorId,
      })
      .returning();
    return row!.id;
  }

  /** The fixed context an experiment agent receives: metadata plus recent conversation. */
  async planningContext(experimentId: string, windowSize = 50): Promise<string> {
    const messages = await this.db
      .select({
        name: users.name,
        body: experimentMessages.body,
        createdAt: experimentMessages.createdAt,
      })
      .from(experimentMessages)
      .innerJoin(users, eq(users.id, experimentMessages.userId))
      .where(eq(experimentMessages.experimentId, experimentId))
      .orderBy(desc(experimentMessages.createdAt))
      .limit(windowSize);
    if (!messages.length) return '';
    return `## The recent experiment conversation

${messages
  .reverse()
  .map((m) => `${m.name}: ${m.body}`)
  .join('\n\n')}`;
  }

  async listMessages(
    experimentId: string,
    userId: string,
    limit = 100,
  ): Promise<ExperimentMessage[]> {
    const access = await this.require(experimentId, userId);
    const rows = await this.db
      .select({
        id: experimentMessages.id,
        experimentId: experimentMessages.experimentId,
        userId: users.id,
        name: users.name,
        avatarUrl: users.avatarUrl,
        body: experimentMessages.body,
        createdAt: experimentMessages.createdAt,
      })
      .from(experimentMessages)
      .innerJoin(users, eq(users.id, experimentMessages.userId))
      .where(eq(experimentMessages.experimentId, access.experiment.id))
      .orderBy(desc(experimentMessages.createdAt))
      .limit(limit);
    return rows.reverse().map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  }

  async postMessage(
    experimentId: string,
    userId: string,
    body: string,
    opts: { skipAccessCheck?: boolean } = {},
  ): Promise<ExperimentMessage> {
    const access = opts.skipAccessCheck
      ? {
          experiment: (
            await this.db.select().from(experiments).where(eq(experiments.id, experimentId))
          )[0]!,
        }
      : await this.require(experimentId, userId);
    if (!access.experiment) throw notFound('Experiment not found');
    if (access.experiment.status !== 'active')
      throw conflict('Only an active experiment can continue its conversation.');
    const [row] = await this.db
      .insert(experimentMessages)
      .values({ experimentId: access.experiment.id, userId, body })
      .returning();
    const [author] = await this.db.select().from(users).where(eq(users.id, userId));
    return {
      id: row!.id,
      experimentId: row!.experimentId,
      userId,
      name: author!.name,
      avatarUrl: author!.avatarUrl,
      body: row!.body,
      createdAt: row!.createdAt.toISOString(),
    };
  }
}
