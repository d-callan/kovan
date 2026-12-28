import {
  can,
  canAdministerOrg,
  machineCapabilityProblem,
  normalizeRepoUrl,
  type Machine,
  type MachineRun,
  type MachineHeartbeatSchema,
  type MachineRunRequirements,
  type RegisterMachineSchema,
  type DelegateMachine,
} from '@kovan/shared';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db } from './db/client.js';
import {
  apiKeys,
  machineRuns,
  machines,
  orgMembers,
  tasks as sessions,
  users,
  workspaces,
} from './db/schema.js';
import { conflict, forbidden, machineUnavailable, notFound } from './errors.js';
import { getRole } from './authz.js';
import { inScope, isOrg, orgOfWorkspace, orgWorkspaceIds, type Scope } from './scope.js';
import { requireTaskDependenciesFinished } from './taskDependencies.js';

/** A machine reports every 30 seconds; three missed reports and it counts as offline. */
export const ONLINE_MS = 90_000;

type MachineRow = typeof machines.$inferSelect;
type MachineRunRow = typeof machineRuns.$inferSelect;
type Register = z.infer<typeof RegisterMachineSchema>;
type Heartbeat = z.infer<typeof MachineHeartbeatSchema>;

const OPEN_RUN_STATUSES = ['queued', 'claimed', 'running'] as const;
const LIVE_RUN_STATUSES = ['claimed', 'running'] as const;
const iso = (d: Date | null) => d?.toISOString() ?? null;

/** Whether a claimed/running assignment still has a fresh proof-of-life lease. */
export function machineRunLeaseActive(
  row: Pick<MachineRunRow, 'status' | 'claimedAt' | 'startedAt' | 'runHeartbeatAt'>,
  now = Date.now(),
): boolean {
  if (row.status === 'claimed')
    return Boolean(row.claimedAt && now - row.claimedAt.getTime() < ONLINE_MS);
  if (row.status !== 'running') return false;
  const seenAt = row.runHeartbeatAt ?? row.startedAt;
  return Boolean(seenAt && now - seenAt.getTime() < ONLINE_MS);
}

export function toMachineRun(row: MachineRunRow): MachineRun {
  return {
    id: row.id,
    taskId: row.taskId,
    machineId: row.machineId,
    instructions: row.instructions,
    harness: row.harness,
    model: row.model,
    status: row.status,
    attempt: row.attempt,
    processId: row.processId,
    endReason: row.endReason,
    error: row.error,
    active: machineRunLeaseActive(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    claimedAt: iso(row.claimedAt),
    startedAt: iso(row.startedAt),
    runHeartbeatAt: iso(row.runHeartbeatAt),
    cancellationRequestedAt: iso(row.cancellationRequestedAt),
    endedAt: iso(row.endedAt),
  };
}

const repoKey = (remote: string) => normalizeRepoUrl(remote) ?? remote.trim();
export interface MachineRunReport {
  run: MachineRun;
  /** Whether this call was the transition; duplicate reports don't retrigger side effects. */
  changed: boolean;
  agentUserId: string | null;
}

export interface MachineDelegation {
  run: MachineRun;
  /** Unfinished dependencies the person explicitly chose to start before. */
  overriddenDependencies: { id: string; title: string }[];
}

/**
 * Machines that run agents through an outbound connector. Each is owned by the person who
 * created its connector credential, reports what it has (agents, checkouts, slots) and when
 * it was last heard from. Personal machines are remote-code-execution capability for their
 * owner only; work can be sent to one of the caller's own machines, or the least busy one
 * holding the repository.
 */
export class Machines {
  constructor(private readonly db: Db) {}

  /** Registers a personal machine, or updates it when the same connector credential reports again. */
  async register(scope: Scope, userId: string, input: Register): Promise<Machine> {
    const ownerId = await this.registrationOwner(userId);
    if (!ownerId)
      throw forbidden('Register machines as a person or with a machine API key a person created.');
    const values = {
      platform: input.platform,
      connectorVersion: input.connectorVersion,
      slots: input.slots,
      agents: input.agents,
      repos: input.repos.map((r) => ({ remote: repoKey(r.remote), path: r.path })),
      lastSeenAt: new Date(),
    };
    // Machine names are owner-scoped: two people may both have a personal "laptop" here.
    const [existing] = await this.db
      .select()
      .from(machines)
      .where(
        and(inScope(machines, scope), eq(machines.name, input.name), eq(machines.ownerId, ownerId)),
      );
    if (existing && existing.userId !== userId)
      throw conflict(`Another connector credential already registered "${input.name}".`);
    const [row] = existing
      ? await this.db.update(machines).set(values).where(eq(machines.id, existing.id)).returning()
      : await this.db
          .insert(machines)
          .values({
            ...(isOrg(scope) ? { orgId: scope.orgId } : { workspaceId: scope.workspaceId }),
            userId,
            ownerId,
            access: 'personal',
            name: input.name,
            ...values,
          })
          .returning();
    return (await this.toMachines([row!]))[0]!;
  }

  /** The machine's report: it is alive, and what it has now. */
  async heartbeat(machineId: string, userId: string, input: Heartbeat): Promise<Machine> {
    const row = await this.own(machineId, userId);
    const seenAt = new Date();
    const [updated] = await this.db
      .update(machines)
      .set({
        lastSeenAt: seenAt,
        ...(input.connectorVersion !== undefined
          ? { connectorVersion: input.connectorVersion }
          : {}),
        ...(input.slots !== undefined ? { slots: input.slots } : {}),
        ...(input.agents !== undefined ? { agents: input.agents } : {}),
        ...(input.repos !== undefined
          ? { repos: input.repos.map((r) => ({ remote: repoKey(r.remote), path: r.path })) }
          : {}),
      })
      .where(eq(machines.id, row.id))
      .returning();
    if (input.activeRuns?.length)
      await this.db
        .update(machineRuns)
        .set({ runHeartbeatAt: seenAt, updatedAt: seenAt })
        .where(
          and(
            eq(machineRuns.machineId, row.id),
            inArray(machineRuns.id, input.activeRuns),
            inArray(machineRuns.status, LIVE_RUN_STATUSES),
          ),
        );
    return (await this.toMachines([updated!]))[0]!;
  }

  /** The machines this principal may use in a workspace: personal machines they own. */
  async list(workspaceId: string, userId: string): Promise<Machine[]> {
    const orgId = await orgOfWorkspace(this.db, workspaceId);
    const rows = await this.db
      .select()
      .from(machines)
      .where(
        orgId
          ? or(eq(machines.workspaceId, workspaceId), eq(machines.orgId, orgId))
          : eq(machines.workspaceId, workspaceId),
      )
      .orderBy(machines.name);
    return this.visibleTo(rows, userId);
  }

  /** The organization machines this principal may use. */
  async listOrg(orgId: string, userId: string): Promise<Machine[]> {
    const ids = await orgWorkspaceIds(this.db, orgId);
    const rows = await this.db
      .select()
      .from(machines)
      .where(
        ids.length
          ? or(eq(machines.orgId, orgId), inArray(machines.workspaceId, ids))
          : eq(machines.orgId, orgId),
      )
      .orderBy(machines.name);
    return this.visibleTo(rows, userId);
  }

  async remove(scope: Scope, machineId: string, userId: string): Promise<MachineRow> {
    const [row] = await this.db
      .select()
      .from(machines)
      .where(and(eq(machines.id, machineId), inScope(machines, scope)));
    if (!row) throw notFound('Machine not found');
    const principal = await this.principalOf(userId);
    if (row.ownerId !== principal && !(await this.managesScope(scope, userId)))
      throw forbidden('Only the machine owner or an administrator can remove it.');
    const [gone] = await this.db.delete(machines).where(eq(machines.id, row.id)).returning();
    return gone!;
  }

  /**
   * Where new work in this workspace runs. A machine by id must be in the workspace and have
   * a free slot; work for an offline machine queues until its connector reports back. "auto"
   * takes the least busy online machine that holds the workspace's repository, falling back
   * to the least busy offline one so phone-created work queues instead of failing when every
   * machine is asleep. It fails only when no machine holds the repository or every slot is
   * full — a stalled or dead run keeps its slot until the owner retries, reassigns or
   * cancels it, so capacity is never silently oversubscribed.
   */
  async choose(
    workspaceId: string,
    userId: string,
    choice: string,
    requirements: MachineRunRequirements = {},
  ): Promise<string> {
    const list = await this.list(workspaceId, userId);
    if (choice !== 'auto') {
      const m = list.find((x) => x.id === choice);
      if (!m) throw notFound('Machine not found');
      if (m.running >= m.slots)
        throw machineUnavailable(`${m.name} is busy (${m.running} of ${m.slots} slots in use).`);
      const incapable = machineCapabilityProblem(m, requirements);
      if (incapable) throw machineUnavailable(incapable);
      return m.id;
    }
    const [ws] = await this.db
      .select({ repoUrl: workspaces.repoUrl })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    const repo = ws?.repoUrl ?? null;
    const holding = list.filter((m) => !repo || m.repos.some((r) => r.remote === repo));
    const capable = holding.filter((m) => !machineCapabilityProblem(m, requirements));
    const free = capable.filter((m) => m.online && m.running < m.slots);
    const queueable = capable.filter((m) => m.running < m.slots);
    const pool = free.length > 0 ? free : queueable;
    if (pool.length === 0)
      throw machineUnavailable(
        holding.length === 0
          ? `No registered machine holds ${repo ?? 'this repository'}.`
          : capable.length === 0
            ? `No machine that holds ${repo ?? 'this repository'} can run the requested work.`
            : 'Every capable machine that holds the repository is busy.',
      );
    pool.sort(
      (a, b) =>
        a.running / a.slots - b.running / b.slots ||
        Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt),
    );
    return pool[0]!.id;
  }

  /** Open run assignments for a machine: queued work, live work, and cancellation requests. */
  async runs(machineId: string): Promise<MachineRun[]> {
    const rows = await this.db
      .select({ run: machineRuns })
      .from(machineRuns)
      .innerJoin(sessions, eq(sessions.id, machineRuns.taskId))
      .where(
        and(eq(machineRuns.machineId, machineId), inArray(machineRuns.status, OPEN_RUN_STATUSES)),
      )
      .orderBy(machineRuns.createdAt);
    return rows.map((r) => toMachineRun(r.run));
  }

  /** Atomically claims queued work for this connector credential. */
  async claim(runId: string, userId: string): Promise<MachineRun> {
    const [row] = await this.db.select().from(machineRuns).where(eq(machineRuns.id, runId));
    if (!row) throw notFound('Machine run not found');
    await this.own(row.machineId, userId);
    if (row.status === 'claimed' && row.claimedBy === userId) return toMachineRun(row);
    if (row.status !== 'queued') throw conflict('This machine run has already been claimed.');
    const now = new Date();
    const [claimed] = await this.db
      .update(machineRuns)
      .set({ status: 'claimed', claimedBy: userId, claimedAt: now, updatedAt: now })
      .where(and(eq(machineRuns.id, row.id), eq(machineRuns.status, 'queued')))
      .returning();
    if (!claimed) throw conflict('This machine run has already been claimed.');
    return toMachineRun(claimed);
  }

  /** The owning connector reports lifecycle for a claimed run. */
  async reportRun(
    runId: string,
    userId: string,
    outcome: 'started' | 'failed' | 'cancelled',
    input: { error?: string; processId?: string | null } = {},
  ): Promise<MachineRunReport> {
    const [row] = await this.db.select().from(machineRuns).where(eq(machineRuns.id, runId));
    if (!row) throw notFound('Machine run not found');
    await this.own(row.machineId, userId);
    if (!OPEN_RUN_STATUSES.includes(row.status as (typeof OPEN_RUN_STATUSES)[number]))
      return { run: toMachineRun(row), changed: false, agentUserId: row.agentUserId };
    const now = new Date();
    const values =
      outcome === 'started'
        ? {
            status: 'running' as const,
            startedAt: row.startedAt ?? now,
            runHeartbeatAt: now,
            processId: input.processId ?? row.processId,
            error: null,
            updatedAt: now,
          }
        : outcome === 'failed'
          ? {
              status: 'failed' as const,
              endReason: row.cancellationRequestedAt ? 'cancelled' : 'startup',
              error: (input.error ?? 'The machine could not start the work.').slice(0, 1000),
              processId: input.processId ?? row.processId,
              endedAt: now,
              updatedAt: now,
            }
          : {
              status: 'cancelled' as const,
              endReason: 'cancelled',
              error: null,
              processId: input.processId ?? row.processId,
              endedAt: now,
              updatedAt: now,
            };
    const [updated] = await this.db
      .update(machineRuns)
      .set(values)
      .where(
        and(
          eq(machineRuns.id, row.id),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .returning();
    if (!updated) return { run: toMachineRun(row), changed: false, agentUserId: row.agentUserId };
    return { run: toMachineRun(updated), changed: true, agentUserId: row.agentUserId };
  }

  /**
   * The connector posts the reply an agent-dispatched planning run produced: the run must
   * carry its agent persona, and the run closes succeeded. Returns null when the run has
   * nothing to reply into (no agent attribution or no project) or was already closed —
   * the connector treats that as done rather than an error.
   */
  async replyToRun(
    runId: string,
    userId: string,
  ): Promise<{ run: MachineRun; projectId: string; agentUserId: string } | null> {
    const [row] = await this.db.select().from(machineRuns).where(eq(machineRuns.id, runId));
    if (!row) throw notFound('Machine run not found');
    await this.own(row.machineId, userId);
    if (!row.agentUserId) return null;
    if (!OPEN_RUN_STATUSES.includes(row.status as (typeof OPEN_RUN_STATUSES)[number])) return null;
    const [session] = await this.db
      .select({ projectId: sessions.projectId })
      .from(sessions)
      .where(eq(sessions.id, row.taskId));
    if (!session?.projectId) return null;
    const now = new Date();
    const [updated] = await this.db
      .update(machineRuns)
      .set({
        status: 'succeeded' as const,
        endReason: 'replied',
        error: null,
        endedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(machineRuns.id, row.id),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .returning();
    if (!updated) return null;
    return {
      run: toMachineRun(updated),
      projectId: session.projectId,
      agentUserId: row.agentUserId,
    };
  }

  /**
   * Gives a machineless draft/ready task its first delegated execution. Delegation is the
   * activation decision: the task leaves its preparatory state before the connector claims it.
   */
  async delegate(
    taskId: string,
    userId: string,
    input: DelegateMachine,
  ): Promise<MachineDelegation> {
    const [session] = await this.db
      .select({
        id: sessions.id,
        workspaceId: sessions.workspaceId,
        kind: sessions.kind,
        taskState: sessions.taskState,
        machineId: sessions.machineId,
      })
      .from(sessions)
      .where(eq(sessions.id, taskId));
    if (!session) throw notFound('Task not found');
    if (session.kind !== 'task') throw conflict('Only implementation tasks can be delegated.');
    if (session.taskState !== 'draft' && session.taskState !== 'ready')
      throw conflict('Only a draft or ready task can be delegated for its first machine run.');
    if (session.machineId)
      throw conflict('This task already has machine work; retry, reassign, or cancel that run.');
    const overriddenDependencies = await requireTaskDependenciesFinished(
      this.db,
      taskId,
      input.overrideDependencies,
    );
    const machineId = await this.choose(session.workspaceId, userId, input.machine, {
      harness: input.machineHarness,
      model: input.machineModel,
      executable: true,
    });
    const now = new Date();
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: machineRuns.id })
        .from(machineRuns)
        .where(eq(machineRuns.taskId, taskId))
        .limit(1);
      if (existing)
        throw conflict('This task already has machine work; retry, reassign, or cancel that run.');
      const [run] = await tx
        .insert(machineRuns)
        .values({
          taskId,
          machineId,
          instructions: input.instructions,
          harness: input.machineHarness,
          model: input.machineModel,
        })
        .returning();
      await tx
        .update(sessions)
        .set({
          machineId,
          worktreePath: null,
          status: 'active',
          taskState: 'active',
          endedAt: null,
          updatedAt: now,
        })
        .where(eq(sessions.id, taskId));
      return { run: toMachineRun(run!), overriddenDependencies };
    });
  }

  /** Explicitly retries failed, cancelled, queued, or stale machine instructions. */
  async retry(taskId: string, userId: string): Promise<MachineRun> {
    const [row] = await this.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.taskId, taskId))
      .orderBy(desc(machineRuns.createdAt))
      .limit(1);
    if (!row) throw notFound('Machine assignment not found');
    const [machine] = await this.db.select().from(machines).where(eq(machines.id, row.machineId));
    if (!machine) throw notFound('Machine not found');
    if ((await this.principalOf(userId)) !== machine.ownerId)
      throw forbidden('Only the machine owner can retry its assigned work.');
    const online = Date.now() - machine.lastSeenAt.getTime() < ONLINE_MS;
    if (machineRunLeaseActive(row) && online)
      throw conflict('The machine run is still active; wait for it or cancel it first.');
    if (row.status === 'succeeded') throw conflict('This machine run already finished.');
    const now = new Date();
    const [updated] = await this.db
      .update(machineRuns)
      .set({
        status: 'queued',
        attempt: row.attempt + 1,
        processId: null,
        endReason: null,
        error: null,
        claimedBy: null,
        claimedAt: null,
        startedAt: null,
        runHeartbeatAt: null,
        cancellationRequestedAt: null,
        endedAt: null,
        updatedAt: now,
      })
      .where(eq(machineRuns.id, row.id))
      .returning();
    // Retrying is an explicit decision to execute again: reopen the durable task's room before
    // the connector prompts it (lane joins are closed while the room is ended).
    await this.db
      .update(sessions)
      .set({ status: 'active', taskState: 'active', endedAt: null, updatedAt: now })
      .where(
        and(
          eq(sessions.id, taskId),
          eq(sessions.kind, 'task'),
          inArray(sessions.taskState, ['draft', 'ready', 'active', 'review']),
        ),
      );
    return toMachineRun(updated!);
  }

  /**
   * Moves assigned work to another of the owner's machines. Like retry, only when the run is
   * not actively leased on a machine that is still reporting: live work must be cancelled
   * first, so a lane is never silently duplicated. The run requeues on the target with a new
   * attempt; the old machine's slot frees and its checkout path no longer applies.
   */
  async reassign(taskId: string, userId: string, machineId: string): Promise<MachineRun> {
    const [row] = await this.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.taskId, taskId))
      .orderBy(desc(machineRuns.createdAt))
      .limit(1);
    if (!row) throw notFound('Machine assignment not found');
    const [machine] = await this.db.select().from(machines).where(eq(machines.id, row.machineId));
    if (!machine) throw notFound('Machine not found');
    if ((await this.principalOf(userId)) !== machine.ownerId)
      throw forbidden('Only the machine owner can reassign its assigned work.');
    const online = Date.now() - machine.lastSeenAt.getTime() < ONLINE_MS;
    if (machineRunLeaseActive(row) && online)
      throw conflict('The machine run is still active; wait for it or cancel it first.');
    if (row.status === 'succeeded') throw conflict('This machine run already finished.');
    const [session] = await this.db
      .select({ workspaceId: sessions.workspaceId, kind: sessions.kind })
      .from(sessions)
      .where(eq(sessions.id, taskId));
    if (!session) throw notFound('Task not found');
    const visible = await this.list(session.workspaceId, userId);
    const target = visible.find((m) => m.id === machineId);
    if (!target) throw notFound('Machine not found among your machines here.');
    const incapable = machineCapabilityProblem(target, {
      harness: row.harness,
      model: row.model,
      resume: session.kind === 'planning',
      executable: row.instructions !== null,
    });
    if (incapable) throw machineUnavailable(incapable);
    // The same machine is a retry in place: the run already holds its slot there.
    if (target.id !== row.machineId && target.running >= target.slots)
      throw conflict(`${target.name} is busy (${target.running} of ${target.slots} slots in use).`);
    const now = new Date();
    const [updated] = await this.db
      .update(machineRuns)
      .set({
        machineId: target.id,
        status: 'queued',
        attempt: row.attempt + 1,
        processId: null,
        endReason: null,
        error: null,
        claimedBy: null,
        claimedAt: null,
        startedAt: null,
        runHeartbeatAt: null,
        cancellationRequestedAt: null,
        endedAt: null,
        updatedAt: now,
      })
      .where(eq(machineRuns.id, row.id))
      .returning();
    await this.db
      .update(sessions)
      .set({ machineId: target.id, worktreePath: null, updatedAt: now })
      .where(eq(sessions.id, taskId));
    // Reassignment is likewise an explicit decision to execute again; reopen before the
    // target connector prompts, since lane joins are closed while the room is ended.
    await this.db
      .update(sessions)
      .set({ status: 'active', taskState: 'active', endedAt: null, updatedAt: now })
      .where(
        and(
          eq(sessions.id, taskId),
          eq(sessions.kind, 'task'),
          inArray(sessions.taskState, ['draft', 'ready', 'active', 'review']),
        ),
      );
    return toMachineRun(updated!);
  }

  /** Requests cancellation. Live work is stopped by its connector; inactive queued/stale work ends now. */
  async cancel(taskId: string, userId: string): Promise<MachineRun> {
    const [row] = await this.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.taskId, taskId))
      .orderBy(desc(machineRuns.createdAt))
      .limit(1);
    if (!row) throw notFound('Machine assignment not found');
    const [machine] = await this.db.select().from(machines).where(eq(machines.id, row.machineId));
    if (!machine) throw notFound('Machine not found');
    if ((await this.principalOf(userId)) !== machine.ownerId)
      throw forbidden('Only the machine owner can cancel its assigned work.');
    if (!OPEN_RUN_STATUSES.includes(row.status as (typeof OPEN_RUN_STATUSES)[number]))
      throw conflict('This machine run has already ended.');
    if (row.cancellationRequestedAt) return toMachineRun(row);
    const now = new Date();
    const active = machineRunLeaseActive(row);
    const values =
      row.status === 'queued' || !active
        ? {
            status: 'cancelled' as const,
            endReason: 'cancelled',
            cancellationRequestedAt: now,
            endedAt: now,
            updatedAt: now,
          }
        : { cancellationRequestedAt: now, updatedAt: now };
    const [updated] = await this.db
      .update(machineRuns)
      .set(values)
      .where(eq(machineRuns.id, row.id))
      .returning();
    return toMachineRun(updated!);
  }

  /**
   * Ends claimed/running assignments whose proof-of-life lease expired. The sweep deliberately
   * does not requeue them: a zombie lane may still exist on the machine, and only the owner can
   * retry/reassign after reconciling that. Closing the lease frees capacity and makes the loss
   * visible instead of letting a dead run hold its slot forever.
   */
  async expireStaleRuns(): Promise<MachineRunRow[]> {
    const rows = await this.db
      .select()
      .from(machineRuns)
      .where(inArray(machineRuns.status, LIVE_RUN_STATUSES));
    const expired: MachineRunRow[] = [];
    for (const row of rows) {
      if (machineRunLeaseActive(row)) continue;
      const now = new Date();
      const cancelled = Boolean(row.cancellationRequestedAt);
      const [updated] = await this.db
        .update(machineRuns)
        .set({
          status: cancelled ? 'cancelled' : 'failed',
          endReason: cancelled ? 'cancelled' : 'lease_expired',
          error: cancelled
            ? null
            : row.status === 'claimed'
              ? 'The machine claimed this work but stopped reporting before it started.'
              : 'The machine stopped reporting while this work was running.',
          endedAt: now,
          updatedAt: now,
        })
        .where(and(eq(machineRuns.id, row.id), inArray(machineRuns.status, ['claimed', 'running'])))
        .returning();
      if (updated) expired.push(updated);
    }
    return expired;
  }

  /** Current lease state for every unfinished machine run, for stall transition announcements. */
  async leaseStates(): Promise<{ taskId: string; active: boolean }[]> {
    const rows = await this.db
      .select({ run: machineRuns })
      .from(machineRuns)
      .innerJoin(sessions, eq(sessions.id, machineRuns.taskId))
      .where(and(eq(sessions.status, 'active'), inArray(machineRuns.status, LIVE_RUN_STATUSES)));
    return rows.map((r) => ({
      taskId: r.run.taskId,
      active: machineRunLeaseActive(r.run),
    }));
  }

  /** Active sessions assigned to machines that stopped reporting. */
  async lost(): Promise<{ taskId: string; machine: string }[]> {
    return this.db
      .select({ taskId: sessions.id, machine: machines.name })
      .from(sessions)
      .innerJoin(machines, eq(machines.id, sessions.machineId))
      .where(
        and(
          eq(sessions.status, 'active'),
          lt(machines.lastSeenAt, new Date(Date.now() - ONLINE_MS)),
        ),
      );
  }

  /** The member a machine reports as (its API key's), or null when it was removed. */
  async nameOf(machineId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ name: machines.name })
      .from(machines)
      .where(eq(machines.id, machineId));
    return row?.name ?? null;
  }

  async userOf(machineId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ userId: machines.userId })
      .from(machines)
      .where(eq(machines.id, machineId));
    return row?.userId ?? null;
  }

  /** The machine running a session says where its checkout is. */
  async setCheckout(taskId: string, userId: string, path: string): Promise<void> {
    const [row] = await this.db
      .select({ machineId: sessions.machineId })
      .from(sessions)
      .where(eq(sessions.id, taskId));
    if (!row) throw notFound('Task not found');
    if (!row.machineId) throw conflict('This task is not running on a registered machine.');
    await this.own(row.machineId, userId);
    await this.db
      .update(sessions)
      .set({ worktreePath: path, updatedAt: new Date() })
      .where(eq(sessions.id, taskId));
  }

  /** The person a user session or credential acts for when choosing execution resources. */
  private async principalOf(userId: string): Promise<string> {
    return (await this.registrationOwner(userId)) ?? userId;
  }

  private async managesScope(scope: Scope, userId: string): Promise<boolean> {
    if (isOrg(scope)) {
      const [member] = await this.db
        .select({ role: orgMembers.role })
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, scope.orgId), eq(orgMembers.userId, userId)));
      return canAdministerOrg(member?.role);
    }
    const role = await getRole(this.db, scope.workspaceId, userId);
    return role !== null && can(role, 'workspace.manageSettings');
  }

  /** Direct connectors own their machines as the signed-in person; machine keys act for their creator. */
  private async registrationOwner(userId: string): Promise<string | null> {
    const [user] = await this.db
      .select({ kind: users.kind })
      .from(users)
      .where(eq(users.id, userId));
    if (user?.kind === 'human') return userId;
    if (user?.kind !== 'service') return null;
    const [key] = await this.db
      .select({ createdBy: apiKeys.createdBy })
      .from(apiKeys)
      .where(eq(apiKeys.userId, userId));
    return key?.createdBy ?? null;
  }

  private async visibleTo(rows: MachineRow[], userId: string): Promise<Machine[]> {
    const principal = await this.principalOf(userId);
    return this.toMachines(rows.filter((r) => r.ownerId === principal));
  }

  private async own(machineId: string, userId: string): Promise<MachineRow> {
    const [row] = /^[0-9a-f-]{36}$/i.test(machineId)
      ? await this.db.select().from(machines).where(eq(machines.id, machineId))
      : [];
    if (!row) throw notFound('Machine not found: it may have been removed.');
    if (row.userId !== userId) throw forbidden('Only the machine itself reports for it.');
    return row;
  }

  private async toMachines(rows: MachineRow[]): Promise<Machine[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const busy = await this.db
      .select({ machineId: machineRuns.machineId, n: sql<number>`count(*)::int` })
      .from(machineRuns)
      .innerJoin(sessions, eq(sessions.id, machineRuns.taskId))
      .where(
        and(
          inArray(machineRuns.machineId, ids),
          eq(sessions.status, 'active'),
          inArray(machineRuns.status, OPEN_RUN_STATUSES),
        ),
      )
      .groupBy(machineRuns.machineId);
    const keys = await this.db
      .select({ userId: apiKeys.userId, name: apiKeys.name })
      .from(apiKeys)
      .where(
        inArray(
          apiKeys.userId,
          rows.map((r) => r.userId),
        ),
      );
    const owners = await this.db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(
        inArray(
          users.id,
          rows.map((r) => r.ownerId),
        ),
      );
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      platform: r.platform,
      slots: r.slots,
      running: busy.find((b) => b.machineId === r.id)?.n ?? 0,
      // Older agentd versions don't say which agent works.
      agents: r.agents.map((a) => ({
        ...a,
        works: a.works ?? false,
        models: a.models ?? [],
        resume: a.resume ?? false,
      })),
      repos: r.repos,
      online: now - r.lastSeenAt.getTime() < ONLINE_MS,
      lastSeenAt: r.lastSeenAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      keyName: keys.find((k) => k.userId === r.userId)?.name ?? null,
      ownerId: r.ownerId,
      ownerName: owners.find((o) => o.id === r.ownerId)?.name ?? null,
      access: r.access,
      connectorVersion: r.connectorVersion,
      scope: r.orgId ? 'organization' : 'workspace',
    }));
  }
}
