import { NO_EVENTS, type EventSink } from '../events/service.js';
import { memberKind } from '../users.js';
import {
  type ReplayEvent,
  MAX_TASK_AGENTS,
  can,
  isFullOrgRole,
  type Role,
  type Activity,
  type ActivityKind,
  type LaneEvent,
  type Outcome,
  type LaneState,
  type LaneTranscript,
  type Participant,
  type ServerMessage,
  type Task,
  type TaskApproval,
  type TaskChanges,
  type TaskLifecycleState,
  canMoveTaskLifecycle,
  taskDependencyGraphHasCycle,
} from '@kovan/shared';
import { NO_PUSH, type PushSink } from '../push/service.js';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, sum } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  EndTaskSchema,
  JoinTaskSchema,
  TaskChangesInputSchema,
  StartTaskSchema,
  MergeTaskDraftsSchema,
  UpdateTaskDraftSchema,
  UpdateTaskOwnerSchema,
} from '@kovan/shared';
import { authorize, getRole } from '../authz.js';
import type { Encryptor } from '../crypto.js';
import type { Db } from '../db/client.js';
import {
  workspaceMembers,
  activities,
  orgMembers,
  projectParticipants,
  projects,
  outcomes,
  pathLocks,
  planSteps,
  taskApprovals,
  taskChanges,
  taskParticipants,
  tasks as sessions,
  subagents,
  taskDependencies,
  journalEvents,
  machineRuns,
  machines,
  transcriptChunks,
  turns,
  users,
  workspaces,
} from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { actingPrincipal } from '../scope.js';
import { redact, redactText } from './redact.js';
import { ONLINE_MS, toMachineRun } from '../machines.js';
import { requireTaskDependenciesFinished } from '../taskDependencies.js';
import { clearQueuedMachineRuns, promoteQueuedMachineRun } from '../machineRunQueue.js';

/** Flush a lane's buffered events to the database after this many, or on a timer. */
const FLUSH_EVENTS = 200;
const FLUSH_INTERVAL_MS = 5_000;
const RETENTION_SWEEP_MS = 6 * 3_600_000;
const MAX_TOUCHED = 100;
const isUuid = (id: string) => /^[0-9a-f-]{36}$/i.test(id);
const UNSTORED = new Set(['tool_progress', 'sync', 'paused', 'resumed', 'conflict']);
/** Long tool output is clipped before it is stored or sent to others. */
const MAX_FIELD = 20_000;

export type TaskRow = typeof sessions.$inferSelect;
type StartInput = z.infer<typeof StartTaskSchema>;
type JoinInput = z.infer<typeof JoinTaskSchema>;
type EndInput = z.infer<typeof EndTaskSchema>;
type MergeTaskDraftsInput = z.infer<typeof MergeTaskDraftsSchema>;
type UpdateTaskDraftInput = z.infer<typeof UpdateTaskDraftSchema>;
type UpdateTaskOwnerInput = z.infer<typeof UpdateTaskOwnerSchema>;

interface LaneLive {
  state: LaneState;
  model: string | null;
  /** Events not yet written, in order. */
  buffer: LaneEvent[];
  /** The agent text accumulated in the current turn, for server-side planning replies. */
  replyText: string;
  /** The experiment publication failure reported before the current turn ended, if any. */
  publishWarning: string | null;
  /** The next chunk number; loaded from the database on first use. */
  nextSeq: number | null;
}

export interface PlanningNotice {
  projectId: string;
  experimentId: string | null;
  agentUserId: string;
  body: string;
}

export type PlanningNoticeSink = (notice: PlanningNotice) => Promise<void>;

const NO_PLANNING_NOTICE: PlanningNoticeSink = async () => {};

/** New desktops tag lane turn boundaries with their local conversation/process id. */
function laneEventMatchesRun(run: { processId: string | null }, processId: string | null): boolean {
  return !processId || !run.processId || run.processId === processId;
}

/** What the session service needs from the realtime hub. */
export interface TaskBroadcast {
  /** To everyone following the session. */
  sendTask(taskId: string, message: ServerMessage): void;
  /** Once to everyone following the workspace or the session, plus a person's own machines. */
  sendRoom(
    workspaceId: string,
    taskId: string,
    message: ServerMessage,
    alsoUserId?: string,
    projectId?: string | null,
  ): void;
  /** Organization-scoped experiment invalidation, when the broadcast hub supports it. */
  sendExperiment?(experimentId: string, message: ServerMessage): void;
}

function clip(value: unknown): unknown {
  if (typeof value === 'string')
    return value.length > MAX_FIELD
      ? `${value.slice(0, MAX_FIELD)}\n… (${value.length - MAX_FIELD} more characters)`
      : value;
  if (Array.isArray(value)) return value.map(clip);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v)]));
  return value;
}

/** Joins streamed text and reasoning deltas so stored chunks stay small. */
export function compactLaneEvents(events: LaneEvent[]): LaneEvent[] {
  const out: LaneEvent[] = [];
  for (const e of events) {
    const last = out.at(-1);
    if (
      last &&
      (e.type === 'text' || e.type === 'reasoning') &&
      last.type === e.type &&
      typeof last['text'] === 'string' &&
      typeof e['text'] === 'string'
    ) {
      out[out.length - 1] = { ...last, text: last['text'] + e['text'] };
    } else out.push(e);
  }
  return out;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * Tasks: the room records, each lane's live state, transcripts and team-wide approvals.
 * Lane events come from the machine running that lane's agent; everyone else gets them live.
 */
export class TaskService {
  /** Push notifications for people away from their desk (set when push is configured). */
  push: PushSink = NO_PUSH;
  /** Where other systems hear what happened (webhooks, the event stream). */
  events: EventSink = NO_EVENTS;
  /** Server-vouched planning-conversation notices, wired to Projects when the app is built. */
  planningNotice: PlanningNoticeSink = NO_PLANNING_NOTICE;

  private readonly lanes = new Map<string, Map<string, LaneLive>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly db: Db,
    private readonly enc: Encryptor,
    private readonly out: TaskBroadcast,
    private readonly log: (message: string) => void = () => {},
  ) {}

  start(): void {
    const flush = setInterval(
      () => void this.flushAll().catch((e) => this.log(String(e))),
      FLUSH_INTERVAL_MS,
    );
    const sweep = setInterval(
      () => void this.sweepRetention().catch((e) => this.log(String(e))),
      RETENTION_SWEEP_MS,
    );
    flush.unref();
    sweep.unref();
    this.timers.push(flush, sweep);
    void this.sweepRetention().catch((e) => this.log(String(e)));
  }

  async close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    await this.flushAll();
  }

  /** Runs `fn` alone for this session: flushes and snapshots never interleave. */
  private withLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(taskId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.locks.set(taskId, next);
    const cleanup = () => {
      if (this.locks.get(taskId) === next) this.locks.delete(taskId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  private lane(taskId: string, userId: string): LaneLive {
    let byUser = this.lanes.get(taskId);
    if (!byUser) this.lanes.set(taskId, (byUser = new Map()));
    let lane = byUser.get(userId);
    if (!lane)
      byUser.set(
        userId,
        (lane = {
          state: 'idle',
          model: null,
          buffer: [],
          replyText: '',
          publishWarning: null,
          nextSeq: null,
        }),
      );
    return lane;
  }

  // ---------- reading ----------

  async row(taskId: string): Promise<TaskRow> {
    if (!/^[0-9a-f-]{36}$/i.test(taskId)) throw notFound('Task not found');
    const [row] = await this.db.select().from(sessions).where(eq(sessions.id, taskId));
    if (!row) throw notFound('Task not found');
    return row;
  }

  private async isServiceCredential(userId: string): Promise<boolean> {
    const [user] = await this.db
      .select({ kind: users.kind })
      .from(users)
      .where(eq(users.id, userId));
    return user?.kind === 'service';
  }

  /** Execution transport may read experiment tasks only while work is actively assigned to their machine. */
  private async experimentExecutionAccess(taskId: string, userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: machineRuns.id })
      .from(machineRuns)
      .innerJoin(machines, eq(machines.id, machineRuns.machineId))
      .where(
        and(
          eq(machineRuns.taskId, taskId),
          or(eq(machines.userId, userId), eq(machines.ownerId, userId)),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  /** The session, if the person may see it (404 otherwise, so ids don't leak). */
  async visible(taskId: string, userId: string): Promise<TaskRow> {
    const row = await this.row(taskId);
    // Experiment execution is organization-scoped work, not project work. The only ordinary
    // task-surface reader today is the machine credential explicitly assigned to execute it;
    // experiment-facing observability must be authorized through the experiment itself.
    if (row.experimentId) {
      if (!(await this.experimentExecutionAccess(taskId, userId))) throw notFound('Task not found');
      return row;
    }
    if (row.projectId) {
      if (!(await this.projectAccess(row.projectId, userId))) throw notFound('Task not found');
      return row;
    }
    await authorize(this.db, row.workspaceId, userId, 'task.view');
    return row;
  }

  /** Organization-full or explicitly invited project access, resolving service keys to their creator. */
  async projectAccess(projectId: string, userId: string): Promise<boolean> {
    return (await this.projectRole(projectId, userId)) !== null;
  }

  /**
   * Ownership names accountable people, never execution authority: the owner must be a human
   * who could actually pick up work in this project today. The check is point-in-time; it does
   * not grant access if the person later loses it.
   */
  async requireTaskOwnerEligible(projectId: string, ownerId: string | null): Promise<void> {
    if (!ownerId) return;
    const [owner] = await this.db
      .select({ kind: users.kind })
      .from(users)
      .where(eq(users.id, ownerId));
    const role = owner?.kind === 'human' ? await this.projectRole(projectId, ownerId) : null;
    if (!role || !can(role, 'task.join'))
      throw badRequest('The owner must be a person who can pick up work in this project.');
  }

  /** Makes an explicit dependency override visible in the task's durable activity. */
  async recordTaskDependencyOverride(
    row: TaskRow,
    userId: string,
    blockers: { id: string; title: string }[],
  ): Promise<void> {
    if (blockers.length === 0) return;
    const actor = await this.nameOf(userId);
    await this.activity(
      row,
      userId,
      'task_dependency_overridden',
      `${actor} started the task before its dependencies finished`,
      blockers.map((task) => `“${task.title}”`).join(', '),
    );
  }

  private async projectPrincipal(userId: string) {
    return actingPrincipal(this.db, userId);
  }

  /** The workspace-role equivalent a person has through a project, or null when hidden. */
  private async projectRole(projectId: string, userId: string): Promise<Role | null> {
    const principal = await this.projectPrincipal(userId);
    if (!principal) return null;
    const [project] = await this.db.select().from(projects).where(eq(projects.id, projectId));
    if (!project || project.isSystem) return null;
    if (principal.workspaceId && principal.workspaceId !== project.workspaceId) return null;
    if (principal.orgId && principal.orgId !== project.orgId) return null;
    const [membership] = await this.db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, project.orgId), eq(orgMembers.userId, principal.id)));
    if (membership?.role === 'owner' || membership?.role === 'admin') return 'owner';
    const [participant] = await this.db
      .select({ role: projectParticipants.role })
      .from(projectParticipants)
      .where(
        and(
          eq(projectParticipants.projectId, projectId),
          eq(projectParticipants.userId, principal.id),
        ),
      );
    if (participant?.role === 'owner') return 'owner';
    if ((membership && isFullOrgRole(membership.role)) || participant) return 'editor';
    // The default project IS the legacy workspace surface: legacy members keep access to it
    // exactly as they had to the workspace's work before projects existed.
    if (project.isDefault) {
      // The legacy surface never resolved principals: an agent's own lane identity was a
      // workspace member in its own right. The bridge keeps exactly that — check both the
      // caller and their principal, since either may hold the legacy membership.
      const ids = userId === principal.id ? [principal.id] : [userId, principal.id];
      const [legacy] = await this.db
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, project.workspaceId),
            inArray(workspaceMembers.userId, ids),
          ),
        );
      // Faithfully: a legacy viewer watches the default project's work exactly as they
      // watched the workspace's before — flattening them into editors would silently widen.
      if (legacy) return legacy.role;
    }
    return null;
  }

  /** Authorizes a session-scoped action through the project when linked, or legacy workspace otherwise. */
  async authorizeTask(
    row: TaskRow,
    userId: string,
    action: Parameters<typeof can>[1],
  ): Promise<Role> {
    if (row.experimentId) {
      if (!(await this.experimentExecutionAccess(row.id, userId))) throw notFound('Task not found');
      return 'owner';
    }
    const role = await this.projectRole(row.projectId, userId);
    if (!role) throw notFound('Task not found');
    if (!can(role, action)) throw forbidden();
    return role;
  }

  async authorizeTaskLane(
    row: TaskRow,
    userId: string,
    action: 'approval.answer' | 'agent.steer',
    lane: { userId: string; hostId: string | null },
  ): Promise<Role> {
    const role = await this.authorizeTask(row, userId, action);
    if (userId === lane.userId || userId === lane.hostId || role === 'owner') return role;
    const [ws] = await this.db
      .select({ othersAgents: workspaces.othersAgents, name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, row.workspaceId));
    if (ws?.othersAgents === 'editors') return role;
    const [person] = await this.db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, lane.hostId ?? lane.userId));
    const owners = row.projectId ? "the project's owners" : "the workspace's owners";
    const verb = action === 'approval.answer' ? 'answer for' : 'give work to';
    throw forbidden(
      `In ${ws?.name ?? 'this task'}, only ${person?.name ?? 'its person'} and ${owners} ${verb} that agent.`,
    );
  }

  private async anyProjectAccess(workspaceId: string, userId: string): Promise<boolean> {
    const principal = await this.projectPrincipal(userId);
    if (!principal) return false;
    const [workspace] = await this.db
      .select({ orgId: workspaces.orgId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!workspace) return false;
    if (principal.workspaceId && principal.workspaceId !== workspaceId) return false;
    if (principal.orgId && principal.orgId !== workspace.orgId) return false;
    const [membership] = await this.db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, workspace.orgId), eq(orgMembers.userId, principal.id)));
    if (membership && isFullOrgRole(membership.role)) return true;
    const [participant] = await this.db
      .select({ projectId: projectParticipants.projectId })
      .from(projectParticipants)
      .innerJoin(projects, eq(projects.id, projectParticipants.projectId))
      .where(
        and(eq(projects.workspaceId, workspaceId), eq(projectParticipants.userId, principal.id)),
      )
      .limit(1);
    return Boolean(participant);
  }

  /** Legacy workspace visibility, with project visibility as a fallback; 404 when neither applies. */
  async workspaceAccess(workspaceId: string, userId: string): Promise<{ legacy: boolean }> {
    const role = await getRole(this.db, workspaceId, userId);
    const legacy = Boolean(role && can(role, 'task.view'));
    if (legacy) return { legacy };
    if (!(await this.anyProjectAccess(workspaceId, userId))) throw notFound('Workspace not found');
    return { legacy };
  }

  private async views(rows: TaskRow[]): Promise<Task[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const people = await this.db
      .select({
        taskId: taskParticipants.taskId,
        userId: taskParticipants.userId,
        mode: taskParticipants.mode,
        harness: taskParticipants.harness,
        model: taskParticipants.model,
        joinedAt: taskParticipants.joinedAt,
        awaitingReason: taskParticipants.awaitingReason,
        snapshotAt: taskParticipants.snapshotAt,
        snapshotSha: taskParticipants.snapshotSha,
        snapshotRef: taskParticipants.snapshotRef,
        paused: taskParticipants.paused,
        hostId: taskParticipants.hostId,
        kind: users.kind,
        name: users.name,
        avatarUrl: users.avatarUrl,
      })
      .from(taskParticipants)
      .innerJoin(users, eq(users.id, taskParticipants.userId))
      .where(and(inArray(taskParticipants.taskId, ids), isNull(taskParticipants.leftAt)))
      .orderBy(asc(taskParticipants.joinedAt));
    const steps = await this.db
      .select({
        taskId: planSteps.taskId,
        total: sql<number>`count(*)::int`,
        done: sql<number>`count(*) filter (where ${planSteps.status} = 'done')::int`,
        waiting: sql<number>`count(*) filter (where ${planSteps.runState} in ('waiting', 'waiting_for_approval'))::int`,
        running: sql<number>`count(*) filter (where ${planSteps.runState} = 'running')::int`,
        tasksDone: sql<number>`count(*) filter (where ${planSteps.runState} = 'done')::int`,
        failed: sql<number>`count(*) filter (where ${planSteps.runState} = 'failed')::int`,
        blocked: sql<number>`count(*) filter (where ${planSteps.runState} = 'blocked')::int`,
        cancelled: sql<number>`count(*) filter (where ${planSteps.runState} = 'cancelled')::int`,
      })
      .from(planSteps)
      .where(inArray(planSteps.taskId, ids))
      .groupBy(planSteps.taskId);
    const asking = await this.db
      .select({
        taskId: planSteps.taskId,
        stepId: planSteps.id,
        title: planSteps.title,
        reason: planSteps.approvalReason,
      })
      .from(planSteps)
      .where(and(inArray(planSteps.taskId, ids), eq(planSteps.approval, 'pending')))
      .orderBy(asc(planSteps.position));
    const costs = await this.db
      .select({ taskId: turns.taskId, cost: sum(turns.cost) })
      .from(turns)
      .where(inArray(turns.taskId, ids))
      .groupBy(turns.taskId);
    const locks = await this.db
      .select({ taskId: pathLocks.taskId, path: pathLocks.path, userId: pathLocks.userId })
      .from(pathLocks)
      .where(inArray(pathLocks.taskId, ids));
    const dependencies = await this.db
      .select({
        taskId: taskDependencies.taskId,
        dependsOnTaskId: taskDependencies.dependsOnTaskId,
      })
      .from(taskDependencies)
      .where(inArray(taskDependencies.taskId, ids));
    const unknown = await this.db
      .select({ taskId: outcomes.taskId, n: sql<number>`count(*)::int` })
      .from(outcomes)
      .where(and(inArray(outcomes.taskId, ids), eq(outcomes.status, 'unknown')))
      .groupBy(outcomes.taskId);
    const pending = await this.db
      .select({ taskId: taskApprovals.taskId, n: sql<number>`count(*)::int` })
      .from(taskApprovals)
      .where(and(inArray(taskApprovals.taskId, ids), eq(taskApprovals.status, 'pending')))
      .groupBy(taskApprovals.taskId);
    const children = await this.db
      .select({ taskId: subagents.taskId, n: sql<number>`count(*)::int` })
      .from(subagents)
      .where(
        and(
          inArray(subagents.taskId, ids),
          inArray(subagents.status, ['running', 'checking', 'passed']),
        ),
      )
      .groupBy(subagents.taskId);
    const machineIds = [...new Set(rows.map((r) => r.machineId).filter((m) => m !== null))];
    const machineNames = new Map(
      (machineIds.length
        ? await this.db
            .select({ id: machines.id, name: machines.name, lastSeenAt: machines.lastSeenAt })
            .from(machines)
            .where(inArray(machines.id, machineIds))
        : []
      ).map((m) => [m.id, m]),
    );
    const runRows = ids.length
      ? await this.db
          .select()
          .from(machineRuns)
          .where(inArray(machineRuns.taskId, ids))
          .orderBy(machineRuns.createdAt)
      : [];
    const runsByTask = new Map(runRows.map((r) => [r.taskId, r]));
    const hostNames = new Map<string, string>();
    for (const p of people)
      if (p.hostId && !hostNames.has(p.hostId))
        hostNames.set(p.hostId, await this.nameOf(p.hostId));
    const ownerIds = [...new Set(rows.map((r) => r.ownerId).filter((id) => id !== null))];
    const owners = new Map(
      (ownerIds.length
        ? await this.db
            .select({ id: users.id, name: users.name, avatarUrl: users.avatarUrl })
            .from(users)
            .where(inArray(users.id, ownerIds))
        : []
      ).map((owner) => [owner.id, owner]),
    );

    return rows.map((r) => {
      const live = this.lanes.get(r.id);
      const participants: Participant[] = people
        .filter((p) => p.taskId === r.id)
        .map((p) => {
          const lane = live?.get(p.userId);
          const active = p.mode === 'join' && r.status === 'active';
          const state = active
            ? p.awaitingReason && lane?.state !== 'running'
              ? 'awaiting'
              : (lane?.state ?? 'idle')
            : 'idle';
          return {
            userId: p.userId,
            name: p.name,
            avatarUrl: p.avatarUrl,
            mode: p.mode,
            harness: p.harness,
            model: lane?.model ?? p.model,
            state,
            joinedAt: p.joinedAt.toISOString(),
            awaitingReason: active ? p.awaitingReason : null,
            snapshotAt: iso(p.snapshotAt),
            snapshotSha: p.snapshotSha,
            snapshotRef: p.snapshotRef,
            paused: active ? p.paused : null,
            kind: memberKind(p.kind),
            hostId: p.hostId,
            hostName: p.hostId ? (hostNames.get(p.hostId) ?? null) : null,
          };
        });
      return {
        id: r.id,
        workspaceId: r.workspaceId,
        projectId: r.projectId,
        experimentId: r.experimentId,
        kind: r.kind,
        title: r.title,
        detail: r.detail,
        dependsOn: dependencies.filter((d) => d.taskId === r.id).map((d) => d.dependsOnTaskId),
        owner: r.ownerId ? (owners.get(r.ownerId) ?? null) : null,
        branch: r.branch,
        status: r.status,
        taskState: r.taskState,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        endedAt: iso(r.endedAt),
        participants,
        touchedFiles: r.touchedFiles,
        running: participants
          .filter((p) => p.state === 'running' || p.state === 'waiting')
          .map((p) => ({ userId: p.userId, model: p.model })),
        pendingApprovals: pending.find((x) => x.taskId === r.id)?.n ?? 0,
        cost: Number(costs.find((c) => c.taskId === r.id)?.cost ?? 0),
        plan: (() => {
          const p = steps.find((x) => x.taskId === r.id);
          return { done: p?.done ?? 0, total: p?.total ?? 0 };
        })(),
        stepRuns: (() => {
          const p = steps.find((x) => x.taskId === r.id);
          return {
            waiting: p?.waiting ?? 0,
            running: p?.running ?? 0,
            done: p?.tasksDone ?? 0,
            failed: p?.failed ?? 0,
            blocked: p?.blocked ?? 0,
            cancelled: p?.cancelled ?? 0,
          };
        })(),
        taskApprovals: asking
          .filter((a) => a.taskId === r.id)
          .map((a) => ({ stepId: a.stepId, title: a.title, reason: a.reason ?? '' })),
        locks: locks.filter((l) => l.taskId === r.id).map(({ path, userId }) => ({ path, userId })),
        unknownOutcomes: unknown.find((x) => x.taskId === r.id)?.n ?? 0,
        subagents: children.find((x) => x.taskId === r.id)?.n ?? 0,
        pr:
          r.prUrl && r.prNumber && r.prState
            ? { url: r.prUrl, number: r.prNumber, state: r.prState }
            : null,
        issue: r.issueNumber ? { number: r.issueNumber, url: r.issueUrl } : null,
        machine:
          r.machineId && machineNames.has(r.machineId)
            ? { id: r.machineId, name: machineNames.get(r.machineId)!.name }
            : null,
        worktreePath: r.machineId ? r.worktreePath : null,
        machineRun: r.machineId
          ? (() => {
              const run = runsByTask.get(r.id);
              return run ? toMachineRun(run) : null;
            })()
          : null,
        machineOnline: r.machineId
          ? Date.now() - machineNames.get(r.machineId)!.lastSeenAt.getTime() < ONLINE_MS
          : undefined,
        machineLastSeenAt: r.machineId ? iso(machineNames.get(r.machineId)!.lastSeenAt) : null,
      };
    });
  }

  async view(taskId: string): Promise<Task> {
    const [view] = await this.views([await this.row(taskId)]);
    return view!;
  }

  async list(workspaceId: string, userId: string, status: 'active' | 'ended'): Promise<Task[]> {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.workspaceId, workspaceId),
          eq(sessions.status, status),
          ne(sessions.taskState, 'archived'),
        ),
      )
      .orderBy(desc(sessions.updatedAt))
      .limit(status === 'active' ? 200 : 100);
    const { legacy } = await this.workspaceAccess(workspaceId, userId);
    const service = await this.isServiceCredential(userId);
    const visibleRows = (
      await Promise.all(
        rows.map(async (row) =>
          row.projectId
            ? (await this.projectAccess(row.projectId, userId)) && !(service && row.experimentId)
              ? row
              : null
            : legacy
              ? row
              : null,
        ),
      )
    ).filter((row): row is TaskRow => row !== null);
    return this.views(visibleRows);
  }

  /** Every session of one project, newest first, once the caller may see the project at all. */
  async listProject(projectId: string, userId: string): Promise<Task[]> {
    if (!(await this.projectAccess(projectId, userId))) throw notFound('Project not found');
    const rows = await this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.projectId, projectId), ne(sessions.taskState, 'archived')))
      .orderBy(desc(sessions.updatedAt))
      .limit(200);
    if (await this.isServiceCredential(userId))
      return this.views(rows.filter((row) => !row.experimentId));
    return this.views(rows);
  }

  /** Recent activity across all of one project's sessions, newest first, for the project home. */
  async listProjectActivity(projectId: string, userId: string, limit = 50): Promise<Activity[]> {
    if (!(await this.projectAccess(projectId, userId))) throw notFound('Project not found');
    const rows = await this.db
      .select({ a: activities, name: users.name, experimentId: sessions.experimentId })
      .from(activities)
      .innerJoin(sessions, eq(sessions.id, activities.taskId))
      .leftJoin(users, eq(users.id, activities.actorId))
      .where(eq(sessions.projectId, projectId))
      .orderBy(desc(activities.createdAt))
      .limit(limit);
    const service = await this.isServiceCredential(userId);
    return rows
      .filter((row) => !(service && row.experimentId))
      .map(({ a, name }) => ({
        id: a.id,
        taskId: a.taskId,
        actorId: a.actorId,
        actorName: name,
        kind: a.kind as ActivityKind,
        text: a.text,
        detail: a.detail,
        createdAt: a.createdAt.toISOString(),
      }));
  }

  private toApproval(row: typeof taskApprovals.$inferSelect): TaskApproval {
    return {
      taskId: row.taskId,
      laneUserId: row.laneUserId,
      requestId: row.requestId,
      tool: row.tool,
      kind: row.kind,
      title: row.title,
      detail: this.decryptOr(row.detailEnc, '(unreadable: the encryption key changed)'),
      status: row.status,
      answeredBy: row.answeredBy,
      answeredByName: null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private decryptOr(payload: string, fallback: string): string {
    try {
      return this.enc.decrypt(payload);
    } catch {
      return fallback;
    }
  }

  /** Pending approvals across a workspace's live sessions, for the alerts strip. */
  async pendingApprovals(workspaceId: string, userId: string): Promise<TaskApproval[]> {
    await this.workspaceAccess(workspaceId, userId);
    const rows = await this.db
      .select({
        a: taskApprovals,
        projectId: sessions.projectId,
        experimentId: sessions.experimentId,
      })
      .from(taskApprovals)
      .innerJoin(sessions, eq(sessions.id, taskApprovals.taskId))
      .where(
        and(
          eq(sessions.workspaceId, workspaceId),
          eq(sessions.status, 'active'),
          eq(taskApprovals.status, 'pending'),
        ),
      )
      .orderBy(asc(taskApprovals.createdAt));
    const service = await this.isServiceCredential(userId);
    const visible = [];
    for (const row of rows)
      if (!(service && row.experimentId) && (await this.projectAccess(row.projectId, userId)))
        visible.push(row);
    return visible.map((r) => this.toApproval(r.a));
  }

  private async readChunks(taskId: string): Promise<Map<string, LaneEvent[]>> {
    const chunks = await this.db
      .select({ userId: transcriptChunks.userId, dataEnc: transcriptChunks.dataEnc })
      .from(transcriptChunks)
      .where(eq(transcriptChunks.taskId, taskId))
      .orderBy(asc(transcriptChunks.userId), asc(transcriptChunks.seq));
    const byUser = new Map<string, LaneEvent[]>();
    let unreadable = 0;
    for (const c of chunks) {
      let events: LaneEvent[];
      try {
        events = JSON.parse(this.enc.decrypt(c.dataEnc)) as LaneEvent[];
      } catch {
        // Written with a key this server no longer has; the rest of the transcript still shows.
        unreadable += 1;
        continue;
      }
      byUser.set(c.userId, [...(byUser.get(c.userId) ?? []), ...events]);
    }
    if (unreadable) this.log(`session ${taskId}: ${unreadable} transcript chunk(s) unreadable`);
    return byUser;
  }

  /** Stored events plus what is still buffered. Synchronous, so nothing slips in between. */
  private withBuffers(taskId: string, stored: Map<string, LaneEvent[]>): LaneTranscript[] {
    const byUser = new Map(stored);
    for (const [userId, lane] of this.lanes.get(taskId) ?? [])
      if (lane.buffer.length) byUser.set(userId, [...(byUser.get(userId) ?? []), ...lane.buffer]);
    return [...byUser].map(([userId, events]) => ({ userId, events }));
  }

  async transcript(taskId: string, userId: string): Promise<LaneTranscript[]> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'transcript.view');
    return this.withLock(taskId, async () =>
      this.withBuffers(taskId, await this.readChunks(taskId)),
    );
  }

  /** The transcript for internal use (handoff context); callers check access. */
  transcriptFor(taskId: string): Promise<LaneTranscript[]> {
    return this.withLock(taskId, async () =>
      this.withBuffers(taskId, await this.readChunks(taskId)),
    );
  }

  async finalDiff(taskId: string, userId: string): Promise<string | null> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'diff.view');
    return row.finalDiffEnc
      ? this.decryptOr(row.finalDiffEnc, '(unreadable: the encryption key changed)')
      : null;
  }

  /**
   * A machine's newer view of the live session's changes. Only someone who may work in the
   * session sends one; the room hears that it changed and reads it when it wants.
   */
  async putChanges(
    taskId: string,
    userId: string,
    input: z.infer<typeof TaskChangesInputSchema>,
  ): Promise<void> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'task.join');
    if (row.status !== 'active') throw conflict('This task is no longer running.');
    const now = new Date();
    const values = {
      diffEnc: input.diff ? this.enc.encrypt(redact(input.diff)) : null,
      commit: input.commit,
      updatedAt: now,
    };
    await this.db
      .insert(taskChanges)
      .values({ taskId, userId, ...values })
      .onConflictDoUpdate({
        target: [taskChanges.taskId, taskChanges.userId],
        set: values,
      });
    this.out.sendTask(taskId, {
      type: 'task.changes',
      taskId,
      userId,
      updatedAt: now.toISOString(),
    });
  }

  /** Each machine's latest view of a live session's changes, newest first. */
  async changes(taskId: string, userId: string): Promise<TaskChanges[]> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'diff.view');
    const rows = await this.db
      .select({
        userId: taskChanges.userId,
        userName: users.name,
        diffEnc: taskChanges.diffEnc,
        commit: taskChanges.commit,
        updatedAt: taskChanges.updatedAt,
      })
      .from(taskChanges)
      .innerJoin(users, eq(users.id, taskChanges.userId))
      .where(eq(taskChanges.taskId, taskId))
      .orderBy(desc(taskChanges.updatedAt));
    return rows.map((r) => ({
      userId: r.userId,
      userName: r.userName,
      diff: r.diffEnc
        ? this.decryptOr(r.diffEnc, '(unreadable: the encryption key changed)')
        : null,
      commit: r.commit,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  /**
   * Everything a newcomer needs to catch up, built so that no event is lost or repeated:
   * `subscribe` runs inside the session lock, right after the snapshot is read.
   */
  async snapshot(
    taskId: string,
    userId: string,
    subscribe: (message: ServerMessage, workspaceId: string) => void,
  ): Promise<void> {
    const row = await this.visible(taskId, userId);
    await this.withLock(taskId, async () => {
      const stored = await this.readChunks(taskId);
      const approvals = await this.db
        .select()
        .from(taskApprovals)
        .where(and(eq(taskApprovals.taskId, taskId), eq(taskApprovals.status, 'pending')));
      const session = await this.view(taskId);
      // The lock keeps flushes out, so events that arrived meanwhile are still buffered: take
      // them and subscribe in the same tick, and the live stream continues exactly from here.
      subscribe(
        {
          type: 'task.snapshot',
          task: session,
          lanes: this.withBuffers(taskId, stored),
          approvals: approvals.map((a) => this.toApproval(a)),
        },
        row.workspaceId,
      );
    });
  }

  /** Sends a session-scoped room event, project-filtered for workspace subscribers when linked. */
  private room(row: TaskRow, message: ServerMessage, alsoUserId?: string): void {
    this.out.sendRoom(row.workspaceId, row.id, message, alsoUserId, row.projectId);
  }

  // ---------- changing ----------

  /** Sends the session's current card to everyone following its workspace or the room. */
  async announce(taskId: string): Promise<Task> {
    const session = await this.view(taskId);
    this.out.sendRoom(
      session.workspaceId,
      taskId,
      { type: 'task', task: session },
      undefined,
      session.projectId,
    );
    if (session.experimentId)
      this.out.sendExperiment?.(session.experimentId, {
        type: 'experiment.changed',
        experimentId: session.experimentId,
        artifact: 'execution',
      });
    return session;
  }

  async create(
    workspaceId: string,
    userId: string,
    input: StartInput,
    machineId: string | null = null,
  ): Promise<Task> {
    let projectId = input.projectId ?? null;
    if (projectId) {
      const [project] = await this.db
        .select()
        .from(projects)
        .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)));
      if (!project || !(await this.projectAccess(project.id, userId)))
        throw notFound('Project not found');
    } else {
      // No project chosen: the workspace's default project — its zero-friction bucket, which
      // IS the legacy surface wearing project clothes, so the legacy check is the right one.
      await authorize(this.db, workspaceId, userId, 'task.start');
      const [fallback] = await this.db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.workspaceId, workspaceId), eq(projects.isDefault, true)))
        .limit(1);
      if (!fallback)
        throw new Error(
          `Workspace ${workspaceId} has no default project — the migration invariant is broken.`,
        );
      projectId = fallback.id;
    }
    let issueUrl = input.issue?.url ?? null;
    if (input.issue && !issueUrl) {
      const [ws] = await this.db
        .select({ repoUrl: workspaces.repoUrl })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));
      if (ws?.repoUrl?.startsWith('github.com/'))
        issueUrl = `https://${ws.repoUrl}/issues/${input.issue.number}`;
    }
    const [row] = await this.db
      .insert(sessions)
      .values({
        workspaceId,
        title: input.title,
        detail: redactText(input.detail),
        branch: input.branch,
        taskState: input.taskState,
        createdBy: userId,
        issueNumber: input.issue?.number ?? null,
        issueUrl,
        machineId,
        projectId,
      })
      .returning();
    if (machineId)
      await this.db.insert(machineRuns).values({
        taskId: row!.id,
        machineId,
        instructions: input.instructions,
        harness: input.machineHarness,
        model: input.machineModel,
      });
    const session = await this.announce(row!.id);
    this.events.task(row!.id, 'task.started', { startedBy: await this.nameOf(userId) });
    return session;
  }

  async join(taskId: string, userId: string, input: JoinInput): Promise<Task> {
    const row = await this.row(taskId);
    if (row.projectId) {
      await this.authorizeTask(row, userId, input.mode === 'join' ? 'task.join' : 'task.view');
    } else {
      await authorize(
        this.db,
        row.workspaceId,
        userId,
        input.mode === 'join' ? 'task.join' : 'task.view',
      );
    }
    if (row.status !== 'active') throw conflict('This task is no longer running');
    let overriddenDependencies: { id: string; title: string }[] = [];
    if (input.mode === 'join') {
      if (row.taskState === 'draft' || row.taskState === 'ready')
        overriddenDependencies = await requireTaskDependenciesFinished(
          this.db,
          taskId,
          input.overrideDependencies,
        );
      const [taken] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(taskParticipants)
        .where(
          and(
            eq(taskParticipants.taskId, taskId),
            eq(taskParticipants.mode, 'join'),
            isNull(taskParticipants.leftAt),
            sql`${taskParticipants.userId} <> ${userId}`,
          ),
        );
      if ((taken?.n ?? 0) >= MAX_TASK_AGENTS)
        throw conflict(`This task is full: ${MAX_TASK_AGENTS} agents are already working in it`);
    }
    const [before] = await this.db
      .select({ mode: taskParticipants.mode, leftAt: taskParticipants.leftAt })
      .from(taskParticipants)
      .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, userId)));
    await this.db
      .insert(taskParticipants)
      .values({ taskId, userId, mode: input.mode, harness: input.harness, model: input.model })
      .onConflictDoUpdate({
        target: [taskParticipants.taskId, taskParticipants.userId],
        set: {
          mode: input.mode,
          harness: input.harness,
          model: input.model,
          leftAt: null,
          joinedAt: sql`case when ${taskParticipants.leftAt} is null then ${taskParticipants.joinedAt} else now() end`,
        },
      });
    if (input.mode === 'join' && input.model) this.lane(taskId, userId).model = input.model;
    await this.recordTaskDependencyOverride(row, userId, overriddenDependencies);
    // Opening the session again (or another window of it) isn't news; coming in, or switching
    // between watching and working, is.
    if (!before || before.leftAt || before.mode !== input.mode)
      await this.activity(
        row,
        userId,
        'joined',
        input.mode === 'join'
          ? `${await this.nameOf(userId)} joined with their agent`
          : `${await this.nameOf(userId)} is watching`,
      );
    return this.announce(taskId);
  }

  async leave(taskId: string, userId: string): Promise<Task> {
    await this.visible(taskId, userId);
    await this.db
      .update(taskParticipants)
      .set({ leftAt: new Date() })
      .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, userId)));
    await this.expireApprovals(taskId, userId);
    await this.withLock(taskId, () => this.flushLane(taskId, userId));
    this.lanes.get(taskId)?.delete(userId);
    return this.announce(taskId);
  }

  /** Removes a person's live lanes from a project's sessions after their project access is revoked. */
  async projectAccessRemoved(projectId: string, userId: string): Promise<void> {
    if (await this.projectAccess(projectId, userId)) return;
    const rows = await this.db
      .select({ taskId: taskParticipants.taskId })
      .from(taskParticipants)
      .innerJoin(sessions, eq(sessions.id, taskParticipants.taskId))
      .where(
        and(
          eq(sessions.projectId, projectId),
          eq(sessions.status, 'active'),
          eq(taskParticipants.userId, userId),
          isNull(taskParticipants.leftAt),
        ),
      );
    for (const row of rows) {
      await this.db
        .update(taskParticipants)
        .set({ leftAt: new Date() })
        .where(and(eq(taskParticipants.taskId, row.taskId), eq(taskParticipants.userId, userId)));
      await this.expireApprovals(row.taskId, userId);
      await this.withLock(row.taskId, () => this.flushLane(row.taskId, userId));
      this.lanes.get(row.taskId)?.delete(userId);
      await this.announce(row.taskId);
    }
  }

  /** Applies an organization role change to project-linked live sessions; returns sessions whose live views must close. */
  async organizationAccessChanged(orgId: string, userId: string): Promise<string[]> {
    const orgProjects = await this.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.orgId, orgId));
    const revoked: string[] = [];
    for (const project of orgProjects) {
      if (await this.projectAccess(project.id, userId)) continue;
      await this.projectAccessRemoved(project.id, userId);
      const linked = await this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.projectId, project.id));
      revoked.push(...linked.map((row) => row.id));
    }
    return revoked;
  }

  /**
   * Someone's role in a workspace changed: removed, they leave its live sessions at once;
   * demoted below what working in a lane needs, their lane turns into watching. Either way the
   * approvals waiting on their lane are closed, and everyone in the session sees it.
   */
  async membershipChanged(workspaceId: string, userId: string, role: Role | null): Promise<void> {
    const rows = await this.db
      .select({ taskId: taskParticipants.taskId, mode: taskParticipants.mode })
      .from(taskParticipants)
      .innerJoin(sessions, eq(sessions.id, taskParticipants.taskId))
      .where(
        and(
          eq(sessions.workspaceId, workspaceId),
          eq(sessions.status, 'active'),
          eq(taskParticipants.userId, userId),
          isNull(taskParticipants.leftAt),
        ),
      );
    for (const r of rows) {
      const where = and(eq(taskParticipants.taskId, r.taskId), eq(taskParticipants.userId, userId));
      if (!role) {
        await this.db.update(taskParticipants).set({ leftAt: new Date() }).where(where);
      } else if (r.mode === 'join' && !can(role, 'task.join')) {
        await this.db.update(taskParticipants).set({ mode: 'watch' }).where(where);
      } else continue;
      await this.expireApprovals(r.taskId, userId);
      await this.withLock(r.taskId, () => this.flushLane(r.taskId, userId));
      if (!role) this.lanes.get(r.taskId)?.delete(userId);
      await this.announce(r.taskId);
    }
  }

  /**
   * Edits a task that is still a draft proposal: its scope and which project tasks must finish
   * first. Once accepted, execution order is no longer proposal text that can silently change.
   */
  async updateTaskDraft(
    taskId: string,
    userId: string,
    input: UpdateTaskDraftInput,
  ): Promise<Task> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'task.join');
    if (row.kind !== 'task') throw badRequest('Planning presence has no draft task proposal');
    if (row.taskState !== 'draft')
      throw conflict('Only a draft task can still be edited as a proposal.');
    if (!row.projectId) throw badRequest('Only project task proposals can be edited.');
    if (new Set(input.dependsOn).size !== input.dependsOn.length)
      throw badRequest('A draft cannot list the same dependency twice.');
    if (input.dependsOn.includes(taskId)) throw badRequest('A draft cannot depend on itself.');
    const projectId = row.projectId;
    await this.requireTaskOwnerEligible(projectId, input.ownerId);

    await this.db.transaction(async (tx) => {
      // Dependency edits in one project serialize together, so two complementary edits cannot
      // commit a cycle they each validated against the other's old graph.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${projectId}))`);
      const dependencyRows =
        input.dependsOn.length === 0
          ? []
          : await tx
              .select({
                id: sessions.id,
                projectId: sessions.projectId,
                kind: sessions.kind,
              })
              .from(sessions)
              .where(inArray(sessions.id, input.dependsOn));
      if (
        dependencyRows.length !== input.dependsOn.length ||
        dependencyRows.some(
          (dependency) => dependency.projectId !== projectId || dependency.kind !== 'task',
        )
      )
        throw badRequest('Every dependency must be another task in this project.');
      const existingEdges = await tx
        .select({
          taskId: taskDependencies.taskId,
          dependsOnTaskId: taskDependencies.dependsOnTaskId,
        })
        .from(taskDependencies)
        .innerJoin(sessions, eq(sessions.id, taskDependencies.taskId))
        .where(eq(sessions.projectId, projectId));
      const nextEdges = [
        ...existingEdges.filter((edge) => edge.taskId !== taskId),
        ...input.dependsOn.map((dependsOnTaskId) => ({ taskId: taskId, dependsOnTaskId })),
      ];
      if (taskDependencyGraphHasCycle(nextEdges))
        throw badRequest('Task dependencies must not cycle.');
      const [updated] = await tx
        .update(sessions)
        .set({
          title: input.title,
          detail: redactText(input.detail),
          ownerId: input.ownerId,
          updatedAt: new Date(),
        })
        .where(and(eq(sessions.id, taskId), eq(sessions.taskState, 'draft')))
        .returning({ id: sessions.id });
      if (!updated)
        throw conflict('The task state changed while you were editing it; reload and try again.');
      await tx.delete(taskDependencies).where(eq(taskDependencies.taskId, taskId));
      if (input.dependsOn.length > 0)
        await tx.insert(taskDependencies).values(
          input.dependsOn.map((dependsOnTaskId) => ({
            taskId: taskId,
            dependsOnTaskId,
          })),
        );
    });

    const actor = await this.nameOf(userId);
    await this.activity(row, userId, 'task_draft_edited', `${actor} edited the task proposal`);
    return this.announce(taskId);
  }

  /**
   * Merges draft proposals into one surviving draft. The surviving proposal is still a draft:
   * nothing starts, and its combined scope remains editable before acceptance. Dependencies are
   * collapsed honestly — external prerequisites of every merged draft become prerequisites of the
   * survivor, and work waiting on an absorbed draft now waits on the survivor instead.
   */
  async mergeTaskDrafts(
    taskId: string,
    userId: string,
    input: MergeTaskDraftsInput,
  ): Promise<Task> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'task.join');
    if (row.kind !== 'task') throw badRequest('Planning presence has no draft task proposal');
    if (row.taskState !== 'draft') throw conflict('Only draft task proposals can be merged.');
    if (!row.projectId) throw badRequest('Only project task proposals can be merged.');
    if (input.sourceIds.includes(taskId)) throw badRequest('A draft cannot be merged into itself.');
    const projectId = row.projectId;
    await this.requireTaskOwnerEligible(projectId, input.ownerId);

    const mergedIds = [taskId, ...input.sourceIds];
    const mergedSet = new Set(mergedIds);
    const now = new Date();
    const sources = await this.db.transaction(async (tx) => {
      // Collapsing nodes rewrites edges across the project's graph, so serialize graph edits in
      // the same way draft dependency editing does before validating the resulting graph.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${projectId}))`);
      const sourceRows = await tx
        .select()
        .from(sessions)
        .where(inArray(sessions.id, input.sourceIds));
      if (
        sourceRows.length !== input.sourceIds.length ||
        sourceRows.some((source) => source.projectId !== projectId || source.kind !== 'task')
      )
        throw badRequest('Every merged proposal must be another draft task in this project.');
      if (sourceRows.some((source) => source.taskState !== 'draft'))
        throw conflict('Every merged proposal must still be a draft; reload and try again.');

      const existingEdges = await tx
        .select({
          taskId: taskDependencies.taskId,
          dependsOnTaskId: taskDependencies.dependsOnTaskId,
        })
        .from(taskDependencies)
        .innerJoin(sessions, eq(sessions.id, taskDependencies.taskId))
        .where(eq(sessions.projectId, projectId));

      const survivingDependencies = new Set<string>();
      for (const edge of existingEdges)
        if (mergedSet.has(edge.taskId) && !mergedSet.has(edge.dependsOnTaskId))
          survivingDependencies.add(edge.dependsOnTaskId);

      const nextEdges: { taskId: string; dependsOnTaskId: string }[] = [];
      const seen = new Set<string>();
      const addEdge = (taskId: string, dependsOnTaskId: string) => {
        if (taskId === dependsOnTaskId) return;
        const key = `${taskId}:${dependsOnTaskId}`;
        if (seen.has(key)) return;
        seen.add(key);
        nextEdges.push({ taskId, dependsOnTaskId });
      };
      for (const edge of existingEdges) {
        const taskMerged = mergedSet.has(edge.taskId);
        const dependencyMerged = mergedSet.has(edge.dependsOnTaskId);
        if (!taskMerged && !dependencyMerged) addEdge(edge.taskId, edge.dependsOnTaskId);
        // A task waiting on any absorbed proposal now waits on the combined proposal.
        else if (!taskMerged && dependencyMerged) addEdge(edge.taskId, taskId);
      }
      for (const dependsOnTaskId of survivingDependencies) addEdge(taskId, dependsOnTaskId);
      if (taskDependencyGraphHasCycle(nextEdges))
        throw badRequest(
          'Merging these drafts would create a dependency cycle; edit the ordering first.',
        );

      const [updated] = await tx
        .update(sessions)
        .set({
          title: input.title,
          detail: redactText(input.detail),
          ownerId: input.ownerId,
          updatedAt: now,
        })
        .where(and(eq(sessions.id, taskId), eq(sessions.taskState, 'draft')))
        .returning({ id: sessions.id });
      if (!updated)
        throw conflict('The task state changed while you were merging it; reload and try again.');
      const archived = await tx
        .update(sessions)
        .set({
          taskState: 'archived',
          status: 'ended',
          endedAt: now,
          updatedAt: now,
        })
        .where(and(inArray(sessions.id, input.sourceIds), eq(sessions.taskState, 'draft')))
        .returning({ id: sessions.id });
      if (archived.length !== input.sourceIds.length)
        throw conflict('A merged draft changed while you were merging it; reload and try again.');

      await tx
        .delete(taskDependencies)
        .where(
          or(
            inArray(taskDependencies.taskId, mergedIds),
            inArray(taskDependencies.dependsOnTaskId, mergedIds),
          ),
        );
      const rewritten = nextEdges.filter(
        (edge) => edge.taskId === taskId || edge.dependsOnTaskId === taskId,
      );
      if (rewritten.length > 0) await tx.insert(taskDependencies).values(rewritten);
      return sourceRows;
    });

    const actor = await this.nameOf(userId);
    const sourceTitles = sources.map((source) => `“${source.title}”`).join(', ');
    for (const source of sources) {
      await this.activity(
        source,
        userId,
        'task_proposals_merged',
        `${actor} merged this task proposal into “${input.title}”`,
      );
      await this.announce(source.id);
    }
    await this.activity(
      row,
      userId,
      'task_proposals_merged',
      `${actor} merged ${sources.length} task proposal${sources.length === 1 ? '' : 's'} into this one`,
      sourceTitles,
    );
    return this.announce(taskId);
  }

  /**
   * Reassigns accountability for accepted work. Ownership is deliberately not execution
   * authority: it does not join a lane, choose a machine, or widen the owner's access.
   */
  async setTaskOwner(taskId: string, userId: string, input: UpdateTaskOwnerInput): Promise<Task> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'work.assign');
    if (row.kind !== 'task') throw badRequest('Planning presence has no task owner');
    if (!row.projectId) throw badRequest('Only project tasks can have an owner.');
    if (row.taskState === 'draft')
      throw conflict('Edit the draft proposal to change its suggested owner.');
    if (row.taskState === 'archived') throw conflict('An archived task cannot be reassigned.');
    if (row.ownerId === input.ownerId) return this.view(taskId);
    await this.requireTaskOwnerEligible(row.projectId, input.ownerId);

    const ownerUnchanged = row.ownerId
      ? eq(sessions.ownerId, row.ownerId)
      : isNull(sessions.ownerId);
    const [updated] = await this.db
      .update(sessions)
      .set({ ownerId: input.ownerId, updatedAt: new Date() })
      .where(
        and(
          eq(sessions.id, taskId),
          inArray(sessions.taskState, ['ready', 'active', 'review', 'done']),
          ownerUnchanged,
        ),
      )
      .returning({ id: sessions.id });
    if (!updated)
      throw conflict('The task changed while you were reassigning it; reload and try again.');

    const actor = await this.nameOf(userId);
    const ownerName = input.ownerId ? await this.nameOf(input.ownerId) : null;
    const previousName = row.ownerId ? await this.nameOf(row.ownerId) : null;
    await this.activity(
      row,
      userId,
      'task_owner_changed',
      ownerName
        ? `${actor} assigned the task to ${ownerName}`
        : `${actor} left the task unassigned`,
      `${previousName ?? 'unassigned'} → ${ownerName ?? 'unassigned'}`,
    );
    return this.announce(taskId);
  }

  /**
   * Moves the durable task through its lifecycle. This is deliberately separate from ending
   * the execution room: review/done/archive are completion states, so the room must already
   * have ended with its final diff; execution can resume by moving back to active. Rejecting a
   * draft is the one exception: no execution has begun, so archiving it closes its unused room
   * without pretending there is a final diff.
   */
  async setTaskState(taskId: string, userId: string, state: TaskLifecycleState): Promise<Task> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'task.join');
    if (row.kind !== 'task') throw badRequest('Planning presence has no task lifecycle');
    if (row.taskState === state) return this.view(taskId);
    if (!canMoveTaskLifecycle(row.taskState, state))
      throw conflict(`A ${row.taskState} task cannot move directly to ${state}.`);
    const rejectingDraft = row.taskState === 'draft' && state === 'archived';
    if (
      (state === 'review' || state === 'done' || state === 'archived') &&
      row.status !== 'ended' &&
      !rejectingDraft
    )
      throw conflict('End execution with its final diff before completing the task.');
    if (state === 'active' && (row.taskState === 'draft' || row.taskState === 'ready'))
      throw conflict('Pick the task up or delegate it; execution itself activates the work.');
    const reopening =
      row.status === 'ended' &&
      (state === 'active' || (row.taskState === 'draft' && state === 'ready'));
    const closingRejectedDraft = rejectingDraft && row.status !== 'ended';
    const now = new Date();
    const [moved] = await this.db
      .update(sessions)
      .set({
        taskState: state,
        ...(reopening ? { status: 'active' as const, endedAt: null } : {}),
        ...(closingRejectedDraft ? { status: 'ended' as const, endedAt: now } : {}),
        updatedAt: now,
      })
      .where(and(eq(sessions.id, taskId), eq(sessions.taskState, row.taskState)))
      .returning({ id: sessions.id });
    if (!moved)
      throw conflict('The task state changed while you were moving it; reload and try again.');
    const actor = await this.nameOf(userId);
    let summary = `${actor} moved the task to ${state}`;
    if (reopening) summary = `${actor} reopened the task for active work`;
    if (row.taskState === 'draft' && state === 'ready')
      summary = `${actor} accepted the task proposal`;
    if (rejectingDraft) summary = `${actor} rejected the task proposal`;
    await this.activity(
      row,
      userId,
      'task_lifecycle_changed',
      summary,
      `${row.taskState} → ${state}`,
    );
    return this.announce(taskId);
  }

  /** Execution genuinely began, so unfinished preparatory/review work is active again. */
  async executionStarted(taskId: string): Promise<void> {
    const row = await this.row(taskId);
    if (row.kind !== 'task') return;
    // Conditional at the write itself: a person may close the task while the machine is
    // reporting, and that deliberate completion must not be overwritten by the race.
    await this.db
      .update(sessions)
      .set({
        taskState: 'active',
        ...(row.status === 'ended' ? { status: 'active' as const, endedAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(eq(sessions.id, taskId), inArray(sessions.taskState, ['draft', 'ready', 'review'])),
      );
  }

  /** Objective completion (a merged pull request) closes the durable task. */
  async completeTask(taskId: string): Promise<void> {
    await this.db
      .update(sessions)
      .set({ taskState: 'done', updatedAt: new Date() })
      .where(and(eq(sessions.id, taskId), ne(sessions.taskState, 'archived')));
    await this.announce(taskId);
  }

  async end(taskId: string, userId: string, input: EndInput): Promise<Task> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'task.join');
    if (row.status === 'ended') return this.view(taskId);
    await this.withLock(taskId, () => this.flushTask(taskId));
    await this.db
      .update(sessions)
      .set({
        status: 'ended',
        taskState: sql<TaskLifecycleState>`case when ${sessions.taskState} = 'active' then 'review' else ${sessions.taskState} end`,
        endedAt: new Date(),
        updatedAt: new Date(),
        finalDiffEnc: input.diff ? this.enc.encrypt(redact(input.diff)) : null,
      })
      .where(eq(sessions.id, taskId));
    await this.expireApprovals(taskId, null);
    // The final diff is what stays; the live views were only for while it ran.
    await this.db.delete(taskChanges).where(eq(taskChanges.taskId, taskId));
    await this.db
      .update(turns)
      .set({ status: 'stopped', endedAt: new Date() })
      .where(and(eq(turns.taskId, taskId), eq(turns.status, 'running')));
    const endMachineRunsAt = new Date();
    await this.db
      .update(machineRuns)
      .set({
        status: 'cancelled',
        endReason: 'cancelled',
        cancellationRequestedAt: endMachineRunsAt,
        endedAt: endMachineRunsAt,
        updatedAt: endMachineRunsAt,
      })
      .where(and(eq(machineRuns.taskId, taskId), eq(machineRuns.status, 'queued')));
    await this.db
      .update(machineRuns)
      .set({ cancellationRequestedAt: endMachineRunsAt, updatedAt: endMachineRunsAt })
      .where(
        and(eq(machineRuns.taskId, taskId), inArray(machineRuns.status, ['claimed', 'running'])),
      );
    await clearQueuedMachineRuns(this.db, taskId);
    this.lanes.delete(taskId);
    const ended = await this.announce(taskId);
    this.events.task(taskId, 'task.finished', { endedBy: await this.nameOf(userId) });
    return ended;
  }

  /**
   * Deletes an ended session for good: its lanes, transcript, plan, comments and final
   * changes go with it (the foreign keys cascade); what it cost stays in the spend records, which
   * only lose the link. Only a workspace owner or the person who started it may, and only once it
   * has ended: a running session is ended first.
   */
  async remove(taskId: string, userId: string): Promise<void> {
    const row = await this.row(taskId);
    const role = await this.authorizeTask(row, userId, 'task.join');
    if (!can(role, 'task.delete') && row.createdBy !== userId)
      throw forbidden('Only a workspace owner or the person who started the task can delete it');
    if (row.status !== 'ended') throw conflict('End execution before deleting the task');
    await this.db.delete(sessions).where(eq(sessions.id, taskId));
    this.lanes.delete(taskId);
    this.room(row, {
      type: 'task.deleted',
      workspaceId: row.workspaceId,
      taskId,
    });
  }

  /**
   * Events from the sender's own lane, or from an AI teammate's lane their machine runs. Only a
   * joined editor may stream into a live session.
   */
  async laneEvents(
    taskId: string,
    userId: string,
    raw: LaneEvent[],
    touched: string[],
    agentId?: string,
  ): Promise<void> {
    let lane = userId;
    if (agentId) {
      if (!isUuid(taskId) || !isUuid(agentId)) throw notFound('Task not found');
      const [p] = await this.db
        .select({ hostId: taskParticipants.hostId, leftAt: taskParticipants.leftAt })
        .from(taskParticipants)
        .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, agentId)));
      if (!p || p.leftAt || p.hostId !== userId)
        throw forbidden('Only the machine running this AI teammate can stream its lane');
      lane = agentId;
    }
    // One batch at a time per lane, so events keep their order.
    return this.withLock(`lane:${taskId}:${lane}`, () =>
      this.applyLaneEvents(taskId, lane, raw, touched),
    );
  }

  /**
   * Closes a mention-dispatched planning run from the lane's own turn events. Keeping this
   * server-side makes the reply durable across connector restarts; the conditional update is
   * the idempotence boundary, so a connector fallback delivery can never post a duplicate.
   */
  private async closePlanningRun(
    row: TaskRow,
    laneUserId: string,
    reason: string,
    replyText: string,
    errorText: string | null,
    publishWarning: string | null,
    processId: string | null,
    turnId: string | null,
  ): Promise<void> {
    if (row.kind !== 'planning') return;
    const [run] = await this.db
      .select()
      .from(machineRuns)
      .where(
        and(
          eq(machineRuns.taskId, row.id),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .limit(1);
    if (!run) return;
    // Today's connector executes planning instructions in the host person's lane; newer
    // execution may stream the persona's own lane. Either is authoritative for this run.
    const [machine] = await this.db
      .select({ ownerId: machines.ownerId, userId: machines.userId })
      .from(machines)
      .where(eq(machines.id, run.machineId));
    const laneMatches =
      run.agentUserId === laneUserId ||
      machine?.ownerId === laneUserId ||
      machine?.userId === laneUserId;
    if (!run.agentUserId || !laneMatches || !laneEventMatchesRun(run, processId)) return;
    // The live lane normally has the whole turn in memory. After a server restart it does not,
    // so fall back to the encrypted transcript chunks already flushed for that lane.
    let text = replyText;
    let publicationFailure = publishWarning;
    if (!text) {
      const stored = await this.readChunks(row.id);
      const events = stored.get(laneUserId) ?? [];
      const turnStart = events.findLastIndex(
        (e) => e.type === 'turn_start' && (!turnId || e['turnId'] === turnId),
      );
      // If the restart lost even this turn's start event, do not mistake the previous turn's
      // reply for this answer: close visibly as reply-less instead.
      const turnEvents = events.slice(turnStart < 0 ? events.length : turnStart + 1);
      text = turnEvents
        .flatMap((e) => (e.type === 'text' && typeof e['text'] === 'string' ? [e['text']] : []))
        .join('')
        .slice(0, 20_000);
      const publication = turnEvents.findLast((e) => e.type === 'experiment_publish');
      if (!publicationFailure && publication?.['ok'] === false)
        publicationFailure =
          typeof publication['error'] === 'string' ? publication['error'].slice(0, 1000) : null;
    }
    const reply = text.trim();
    const cancelled = Boolean(run.cancellationRequestedAt) || reason === 'stopped';
    const failed = !cancelled && (reason === 'error' || reason === 'step_limit' || !reply);
    const now = new Date();
    const failure =
      errorText?.trim() ||
      (!reply
        ? 'the turn ended without a reply'
        : reason === 'step_limit'
          ? 'the turn hit its step limit'
          : `the turn ended because of ${reason}`);
    const [closed] = await this.db
      .update(machineRuns)
      .set({
        status: cancelled ? 'cancelled' : failed ? 'failed' : 'succeeded',
        endReason: cancelled ? 'cancelled' : failed ? reason || 'failed' : 'replied',
        error: cancelled ? null : failed ? failure.slice(0, 1000) : null,
        startedAt: run.startedAt ?? now,
        endedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(machineRuns.id, run.id),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .returning();
    if (!closed) return;
    await promoteQueuedMachineRun(this.db, row.id);
    if (cancelled) return;
    try {
      await this.planningNotice({
        projectId: row.projectId,
        experimentId: row.experimentId,
        agentUserId: run.agentUserId,
        body:
          (failed
            ? `Kovan could not complete this planning run: ${failure}`
            : reply.slice(0, 20_000)) +
          (publicationFailure
            ? `\n\nKovan could not publish the experiment files: ${publicationFailure}`
            : ''),
      });
    } catch (error) {
      this.log(`planning run ${run.id} notice: ${String(error)}`);
    }
  }

  private async applyLaneEvents(
    taskId: string,
    userId: string,
    raw: LaneEvent[],
    touched: string[],
  ): Promise<void> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'agent.prompt');
    if (row.status !== 'active') throw conflict('This task is no longer running');
    const [me] = await this.db
      .select({ mode: taskParticipants.mode, harness: taskParticipants.harness })
      .from(taskParticipants)
      .where(
        and(
          eq(taskParticipants.taskId, taskId),
          eq(taskParticipants.userId, userId),
          isNull(taskParticipants.leftAt),
        ),
      );
    if (me?.mode !== 'join') throw forbidden('Join the task to run an agent in it');

    const events = raw.map((e) => clip(redact(e)) as LaneEvent);
    const lane = this.lane(taskId, userId);
    // Edits being typed and sync bookkeeping go to everyone watching but aren't part of the
    // stored transcript.
    lane.buffer.push(...events.filter((e) => !UNSTORED.has(e.type)));
    this.out.sendTask(taskId, { type: 'lane.events', taskId, userId, events });

    let changed = false;
    let flush = lane.buffer.length >= FLUSH_EVENTS;
    for (const e of events) {
      if (e.type === 'text' && typeof e['text'] === 'string')
        lane.replyText = (lane.replyText + e['text']).slice(0, 20_000);
      switch (e.type) {
        case 'turn_start': {
          lane.state = 'running';
          lane.model = typeof e['model'] === 'string' ? e['model'] : lane.model;
          lane.replyText = '';
          lane.publishWarning = null;
          changed = true;
          await this.executionStarted(taskId);
          // A new turn in the lane: whatever it was waiting for is over.
          await this.db
            .update(taskParticipants)
            .set({ awaitingReason: null })
            .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, userId)));
          await this.activity(
            row,
            userId,
            'turn_started',
            `${await this.nameOf(userId)} started a turn on ${this.account(row, userId, lane.model, me?.harness ?? null)}`,
            lane.model,
          );
          if (typeof e['turnId'] === 'string')
            await this.db
              .insert(turns)
              .values({ taskId, sponsorId: userId, turnKey: e['turnId'], model: lane.model })
              .onConflictDoNothing();
          break;
        }
        case 'approval': {
          const request = e['request'] as Record<string, unknown> | undefined;
          if (!request || typeof request['id'] !== 'string') break;
          lane.state = 'waiting';
          changed = true;
          const [created] = await this.db
            .insert(taskApprovals)
            .values({
              taskId,
              laneUserId: userId,
              requestId: request['id'].slice(0, 200),
              tool: String(request['tool'] ?? '').slice(0, 100),
              kind: String(request['kind'] ?? 'command').slice(0, 20),
              title: String(request['title'] ?? 'Approve this?').slice(0, 300),
              detailEnc: this.enc.encrypt(String(request['detail'] ?? '')),
            })
            .onConflictDoNothing()
            .returning();
          if (created) {
            this.sendApproval(row.workspaceId, this.toApproval(created), row.projectId);
            this.events.task(taskId, 'approval.requested', {
              laneUserId: userId,
              lane: await this.nameOf(userId),
              requestId: created.requestId,
              tool: created.tool,
              kind: created.kind,
              title: created.title,
            });
            // An AI teammate called in with @ asks whoever called it, if they may answer.
            const asker =
              typeof e['askerId'] === 'string' && isUuid(e['askerId']) ? e['askerId'] : null;
            let askerRole = null;
            if (asker)
              try {
                askerRole = await this.authorizeTask(row, asker, 'approval.answer');
              } catch {
                askerRole = null;
              }
            this.push.emit({
              kind: 'approval',
              taskId,
              laneUserId: userId,
              requestId: created.requestId,
              title: created.title,
              detail: String(request['detail'] ?? ''),
              askerId: askerRole && can(askerRole, 'approval.answer') ? asker : null,
            });
          }
          break;
        }
        case 'limit_hit': {
          // The person's account ran out (or the agent can't go on): someone else can take over.
          const reason = String(e['reason'] ?? 'usage limit').slice(0, 300);
          this.push.emit({ kind: 'limit', taskId, laneUserId: userId, reason });
          await this.db
            .update(taskParticipants)
            .set({ awaitingReason: reason })
            .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, userId)));
          changed = true;
          await this.activity(
            row,
            userId,
            'limit_hit',
            `${await this.nameOf(userId)}'s agent hit a usage limit`,
            'awaiting takeover',
          );
          break;
        }
        case 'sync':
        case 'snapshot': {
          if (typeof e['sha'] !== 'string' || !/^[0-9a-f]{7,64}$/.test(e['sha'])) break;
          await this.db
            .update(taskParticipants)
            .set({
              snapshotSha: e['sha'],
              snapshotRef: typeof e['ref'] === 'string' ? e['ref'].slice(0, 300) : null,
              snapshotAt: new Date(),
            })
            .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, userId)));
          changed = true;
          break;
        }
        case 'paused': {
          // A manual branch switch in the session's checkout, or a sync the remote refused.
          const reason = String(e['reason'] ?? 'paused').slice(0, 300);
          const [before] = await this.db
            .select({ paused: taskParticipants.paused })
            .from(taskParticipants)
            .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, userId)));
          if (before?.paused === reason) break;
          await this.db
            .update(taskParticipants)
            .set({ paused: reason })
            .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, userId)));
          changed = true;
          const sync = e['kind'] === 'sync';
          await this.activity(
            row,
            userId,
            sync ? 'sync_paused' : 'paused',
            sync
              ? `${await this.nameOf(userId)}'s sync is paused`
              : `${await this.nameOf(userId)}'s lane is paused`,
            reason,
          );
          break;
        }
        case 'resumed': {
          const updated = await this.db
            .update(taskParticipants)
            .set({ paused: null })
            .where(
              and(
                eq(taskParticipants.taskId, taskId),
                eq(taskParticipants.userId, userId),
                sql`${taskParticipants.paused} is not null`,
              ),
            )
            .returning({ userId: taskParticipants.userId });
          if (updated.length === 0) break;
          changed = true;
          await this.activity(
            row,
            userId,
            'resumed',
            `${await this.nameOf(userId)} resumed syncing`,
          );
          break;
        }
        case 'conflict': {
          if (typeof e['path'] !== 'string') break;
          await this.activity(
            row,
            userId,
            'conflict',
            `2 versions of ${e['path'].slice(0, 200)}`,
            `${await this.nameOf(userId)} and ${typeof e['with'] === 'string' && /^[0-9a-f-]{36}$/i.test(e['with']) ? await this.nameOf(e['with']) : 'a teammate'} changed the same lines · both kept`,
          );
          break;
        }
        case 'outcome_unknown': {
          if (typeof e['toolId'] !== 'string') break;
          const [created] = await this.db
            .insert(outcomes)
            .values({
              taskId,
              laneUserId: userId,
              toolId: e['toolId'].slice(0, 200),
              command: String(e['command'] ?? '').slice(0, 2000),
              evidenceEnc: this.enc.encrypt(String(e['evidence'] ?? '').slice(0, 20_000)),
            })
            .onConflictDoNothing()
            .returning();
          if (created) {
            this.room(row, {
              type: 'outcome',
              workspaceId: row.workspaceId,
              outcome: this.toOutcome(created),
            });
            await this.activity(
              row,
              userId,
              'outcome_unknown',
              `Outcome unknown: ${created.command.slice(0, 80)}`,
              'cut off mid-flight · never retried',
            );
            changed = true;
          }
          break;
        }
        case 'mode': {
          const mode = String(e['mode'] ?? '');
          if (!['plan', 'request', 'allow', 'full'].includes(mode)) break;
          await this.activity(
            row,
            userId,
            'mode_changed',
            `${await this.nameOf(userId)} switched their agent to ${mode[0]!.toUpperCase()}${mode.slice(1)} permissions`,
            mode === 'full' ? 'no approvals · everyone is warned' : null,
          );
          break;
        }
        case 'steer': {
          if (e['status'] !== 'delivered') break;
          const from = typeof e['fromUserId'] === 'string' ? e['fromUserId'] : userId;
          await this.activity(
            row,
            from,
            'steer',
            from === userId
              ? `${await this.nameOf(userId)} steered their agent`
              : `${await this.nameOf(from)} steered ${await this.nameOf(userId)}'s agent`,
            String(e['text'] ?? '').slice(0, 140),
          );
          break;
        }
        case 'approval_resolved': {
          // The owner's machine settled it (answered there, or the turn was stopped).
          lane.state = 'running';
          changed = true;
          if (typeof e['id'] === 'string')
            await this.settle(
              row.workspaceId,
              taskId,
              userId,
              e['id'],
              e['approved'] === true,
              userId,
              row.projectId,
            );
          break;
        }
        case 'experiment_publish': {
          lane.publishWarning =
            e['ok'] === false && typeof e['error'] === 'string' ? e['error'].slice(0, 1000) : null;
          await this.db
            .update(sessions)
            .set({
              experimentPublicationState: e['ok'] === false ? 'failed' : 'published',
              experimentPublicationError:
                e['ok'] === false && typeof e['error'] === 'string'
                  ? e['error'].slice(0, 1000)
                  : null,
              experimentPublicationAt: new Date(),
            })
            .where(eq(sessions.id, taskId));
          break;
        }
        case 'turn_end': {
          lane.state = 'idle';
          changed = true;
          flush = true;
          const reason = String(e['reason'] ?? 'done');
          this.push.emit({ kind: 'finished', taskId, laneUserId: userId, reason });
          await this.closePlanningRun(
            row,
            userId,
            reason,
            lane.replyText,
            typeof e['error'] === 'string' ? e['error'] : null,
            lane.publishWarning,
            typeof e['processId'] === 'string' ? e['processId'] : null,
            typeof e['turnId'] === 'string' ? e['turnId'] : null,
          );
          if (reason === 'error' || reason === 'step_limit')
            this.events.task(taskId, 'task.failed', {
              laneUserId: userId,
              lane: await this.nameOf(userId),
              reason,
              error: typeof e['error'] === 'string' ? redactText(e['error']).slice(0, 300) : null,
            });
          if (row.machineId) {
            const [run] = await this.db
              .select()
              .from(machineRuns)
              .where(
                and(
                  eq(machineRuns.taskId, taskId),
                  inArray(machineRuns.status, ['claimed', 'running']),
                ),
              )
              .limit(1);
            if (run) {
              const [machine] = await this.db
                .select({ ownerId: machines.ownerId, userId: machines.userId })
                .from(machines)
                .where(eq(machines.id, run.machineId));
              if (
                (machine?.ownerId === userId || machine?.userId === userId) &&
                laneEventMatchesRun(run, typeof e['processId'] === 'string' ? e['processId'] : null)
              ) {
                const finishedAt = new Date();
                const cancelled = Boolean(run.cancellationRequestedAt) || reason === 'stopped';
                const failed = !cancelled && (reason === 'error' || reason === 'step_limit');
                await this.db
                  .update(machineRuns)
                  .set({
                    status: cancelled ? 'cancelled' : failed ? 'failed' : 'succeeded',
                    endReason: reason,
                    error: failed
                      ? typeof e['error'] === 'string'
                        ? e['error'].slice(0, 1000)
                        : `The machine run ended because of ${reason}.`
                      : null,
                    startedAt: run.startedAt ?? finishedAt,
                    endedAt: finishedAt,
                    updatedAt: finishedAt,
                  })
                  .where(eq(machineRuns.id, run.id));
              }
            }
          }
          if (reason === 'stopped' || reason === 'error')
            await this.activity(
              row,
              userId,
              'turn_interrupted',
              e['checkpoint'] === true
                ? `${await this.nameOf(userId)}'s turn stopped at a safe checkpoint`
                : `${await this.nameOf(userId)}'s turn was ${reason === 'stopped' ? 'stopped' : 'interrupted'}`,
              typeof e['error'] === 'string' ? e['error'].slice(0, 200) : null,
            );
          if (typeof e['turnId'] === 'string')
            await this.db
              .update(turns)
              .set({
                status: (['done', 'stopped', 'error', 'step_limit'].includes(reason)
                  ? reason
                  : 'done') as 'done',
                cost: typeof e['cost'] === 'number' ? e['cost'] : 0,
                endedAt: new Date(),
              })
              .where(
                and(
                  eq(turns.taskId, taskId),
                  eq(turns.sponsorId, userId),
                  eq(turns.turnKey, e['turnId']),
                ),
              );
          await this.expireApprovals(taskId, userId);
          break;
        }
      }
    }

    if (touched.length) {
      const merged = [...new Set([...touched.slice().reverse(), ...row.touchedFiles])].slice(
        0,
        MAX_TOUCHED,
      );
      if (merged.join('\n') !== row.touchedFiles.join('\n')) {
        await this.db.update(sessions).set({ touchedFiles: merged }).where(eq(sessions.id, taskId));
        changed = true;
      }
    }
    // Stored before it's announced, so whoever reacts to the announcement finds it.
    if (flush) await this.withLock(taskId, () => this.flushLane(taskId, userId));
    if (changed) {
      await this.db.update(sessions).set({ updatedAt: new Date() }).where(eq(sessions.id, taskId));
      await this.announce(taskId);
    }
  }

  private sendApproval(
    workspaceId: string,
    approval: TaskApproval,
    projectId: string | null = null,
  ): void {
    this.out.sendRoom(
      workspaceId,
      approval.taskId,
      { type: 'approval', approval },
      approval.laneUserId,
      projectId,
    );
  }

  /** Marks a pending approval answered; false when someone else got there first. */
  private async settle(
    workspaceId: string,
    taskId: string,
    laneUserId: string,
    requestId: string,
    approved: boolean,
    by: string,
    projectId: string | null = null,
  ): Promise<TaskApproval | null> {
    const [row] = await this.db
      .update(taskApprovals)
      .set({ status: approved ? 'approved' : 'denied', answeredBy: by, answeredAt: new Date() })
      .where(
        and(
          eq(taskApprovals.taskId, taskId),
          eq(taskApprovals.laneUserId, laneUserId),
          eq(taskApprovals.requestId, requestId),
          eq(taskApprovals.status, 'pending'),
        ),
      )
      .returning();
    if (!row) return null;
    const approval = { ...this.toApproval(row), answeredByName: await this.nameOf(by) };
    this.sendApproval(workspaceId, approval, projectId);
    return approval;
  }

  /**
   * The lane's own person (or whoever runs that AI teammate) answers; so do the workspace's
   * owners, and every editor when the workspace allows it. The first valid answer wins, and goes
   * to the lane owner's machine, which runs (or skips) the action.
   */
  async answer(
    taskId: string,
    userId: string,
    laneUserId: string,
    requestId: string,
    approved: boolean,
  ): Promise<TaskApproval> {
    const row = await this.row(taskId);
    const [lane] = await this.db
      .select({ hostId: taskParticipants.hostId })
      .from(taskParticipants)
      .where(and(eq(taskParticipants.taskId, taskId), eq(taskParticipants.userId, laneUserId)));
    await this.authorizeTaskLane(row, userId, 'approval.answer', {
      userId: laneUserId,
      hostId: lane?.hostId ?? null,
    });
    if (row.status !== 'active') throw conflict('This task is no longer running');
    const settled = await this.settle(
      row.workspaceId,
      taskId,
      laneUserId,
      requestId,
      approved,
      userId,
      row.projectId,
    );
    if (!settled) throw conflict('Someone already answered this');
    // Who let an agent do something (or didn't) is part of the session's story.
    const whose =
      userId === laneUserId ? 'their own agent' : `${await this.nameOf(laneUserId)}'s agent`;
    await this.activity(
      row,
      userId,
      'approval_answered',
      `${await this.nameOf(userId)} ${approved ? 'approved' : 'denied'} ${whose}: ${settled.title}`,
      settled.detail ? redactText(settled.detail.split('\n')[0]!.slice(0, 200)) : null,
    );
    await this.announce(taskId);
    return settled;
  }

  private async expireApprovals(taskId: string, laneUserId: string | null): Promise<void> {
    const expired = await this.db
      .update(taskApprovals)
      .set({ status: 'expired' })
      .where(
        and(
          eq(taskApprovals.taskId, taskId),
          eq(taskApprovals.status, 'pending'),
          ...(laneUserId ? [eq(taskApprovals.laneUserId, laneUserId)] : []),
        ),
      )
      .returning();
    if (expired.length === 0) return;
    const [s] = await this.db
      .select({ w: sessions.workspaceId, projectId: sessions.projectId })
      .from(sessions)
      .where(eq(sessions.id, taskId));
    for (const a of expired) this.sendApproval(s!.w, this.toApproval(a), s!.projectId);
  }

  // ---------- activity ----------

  private readonly names = new Map<string, string>();

  async nameOf(userId: string): Promise<string> {
    const known = this.names.get(userId);
    if (known) return known;
    const [u] = await this.db.select({ name: users.name }).from(users).where(eq(users.id, userId));
    const name = u?.name ?? 'Someone';
    this.names.set(userId, name);
    return name;
  }

  /** Whose account a turn runs on, in words: "his OpenAI subscription", "their OpenRouter key". */
  private account(
    _row: TaskRow,
    _userId: string,
    model: string | null,
    harness: string | null,
  ): string {
    if (harness === 'claude-code' || model?.startsWith('claude-code'))
      return 'their Claude subscription';
    if (harness === 'codex' || model?.startsWith('codex')) return 'their OpenAI subscription';
    if (harness === 'antigravity' || model?.startsWith('antigravity'))
      return 'their Google account';
    if (harness === 'devin' || model?.startsWith('devin')) return 'their Cognition plan';
    if (model?.startsWith('@')) return `their ${model.split('/')[0]} provider`;
    return 'their OpenRouter key';
  }

  toOutcome(row: typeof outcomes.$inferSelect): Outcome {
    return {
      id: row.id,
      taskId: row.taskId,
      laneUserId: row.laneUserId,
      toolId: row.toolId,
      command: row.command,
      evidence: this.decryptOr(row.evidenceEnc, '(unreadable: the encryption key changed)'),
      status: row.status,
      recordedBy: row.recordedBy,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /** Adds a line to the session's activity feed and tells everyone watching. */
  async activity(
    row: TaskRow,
    actorId: string | null,
    kind: ActivityKind,
    text: string,
    detail: string | null = null,
  ): Promise<Activity> {
    const [created] = await this.db
      .insert(activities)
      .values({ workspaceId: row.workspaceId, taskId: row.id, actorId, kind, text, detail })
      .returning();
    await this.journal(row, {
      kind: `activity.${kind}`,
      actorId,
      summary: text,
      ...(detail ? { data: { detail } } : {}),
    });
    const activity: Activity = {
      id: created!.id,
      taskId: row.id,
      actorId,
      actorName: actorId ? await this.nameOf(actorId) : null,
      kind,
      text,
      detail,
      createdAt: created!.createdAt.toISOString(),
    };
    this.room(row, {
      type: 'activity',
      workspaceId: row.workspaceId,
      activity,
    });
    return activity;
  }

  async listActivity(taskId: string, userId: string): Promise<Activity[]> {
    await this.visible(taskId, userId);
    const rows = await this.db
      .select({ a: activities, name: users.name })
      .from(activities)
      .leftJoin(users, eq(users.id, activities.actorId))
      .where(eq(activities.taskId, taskId))
      .orderBy(desc(activities.createdAt))
      .limit(200);
    return rows.map(({ a, name }) => ({
      id: a.id,
      taskId: a.taskId,
      actorId: a.actorId,
      actorName: name,
      kind: a.kind as ActivityKind,
      text: a.text,
      detail: a.detail,
      createdAt: a.createdAt.toISOString(),
    }));
  }

  // ---------- the journal ----------

  /**
   * Records something that happened to the session's agent work, in order. Secrets are masked
   * before anything is written; details are encrypted like transcripts.
   */
  async journal(
    session: { id: string; workspaceId: string },
    entry: {
      kind: string;
      actorId?: string | null;
      stepId?: string | null;
      subagentId?: string | null;
      summary: string;
      data?: Record<string, unknown>;
    },
  ): Promise<void> {
    await this.db.insert(journalEvents).values({
      workspaceId: session.workspaceId,
      taskId: session.id,
      kind: entry.kind,
      actorId: entry.actorId ?? null,
      stepId: entry.stepId ?? null,
      subagentId: entry.subagentId ?? null,
      summary: redactText(entry.summary).slice(0, 500),
      dataEnc: entry.data ? this.enc.encrypt(JSON.stringify(redact(entry.data))) : null,
    });
  }

  /**
   * The session's story for replay: the Brain's journal and what the agents did in their lanes
   * (model choices, tools, approvals, costs, turn ends), merged by time. Nothing runs again.
   */
  async replay(taskId: string, userId: string): Promise<ReplayEvent[]> {
    const row = await this.row(taskId);
    await this.authorizeTask(row, userId, 'transcript.view');
    const names = new Map<string, string>();
    const nameOf = async (id: string | null) => {
      if (!id) return null;
      if (!names.has(id)) names.set(id, await this.nameOf(id));
      return names.get(id)!;
    };
    const events: ReplayEvent[] = [];
    const journal = await this.db
      .select()
      .from(journalEvents)
      .where(eq(journalEvents.taskId, taskId))
      .orderBy(asc(journalEvents.seq))
      .limit(5000);
    for (const j of journal) {
      let data: Record<string, unknown> | null = null;
      if (j.dataEnc)
        try {
          data = JSON.parse(this.enc.decrypt(j.dataEnc)) as Record<string, unknown>;
        } catch {
          data = { unreadable: true };
        }
      events.push({
        source: 'journal',
        seq: j.seq,
        at: j.createdAt.toISOString(),
        kind: j.kind,
        actorName: await nameOf(j.actorId),
        laneName: null,
        summary: j.summary,
        detail: typeof data?.['detail'] === 'string' ? data['detail'] : null,
        refs: {
          ...(j.stepId ? { stepId: j.stepId } : {}),
          ...(j.subagentId ? { subagentId: j.subagentId } : {}),
        },
        data,
      });
    }
    const chunks = await this.db
      .select({
        userId: transcriptChunks.userId,
        dataEnc: transcriptChunks.dataEnc,
        createdAt: transcriptChunks.createdAt,
      })
      .from(transcriptChunks)
      .where(eq(transcriptChunks.taskId, taskId))
      .orderBy(asc(transcriptChunks.createdAt), asc(transcriptChunks.seq));
    // Tool calls someone declined: their end isn't a failure.
    const denied = new Set<string>();
    for (const c of chunks) {
      let lane: LaneEvent[];
      try {
        lane = JSON.parse(this.enc.decrypt(c.dataEnc)) as LaneEvent[];
      } catch {
        continue;
      }
      const laneName = await nameOf(c.userId);
      for (const e of lane) {
        const line = laneLine(e, denied);
        if (line)
          events.push({
            source: 'lane',
            seq: null,
            at: c.createdAt.toISOString(),
            actorName: laneName,
            laneName,
            ...line,
          });
      }
    }
    // By time; the journal's own order breaks ties, and lane events keep theirs (stable sort).
    return events.sort(
      (a, b) => a.at.localeCompare(b.at) || (a.seq ?? Infinity) - (b.seq ?? Infinity),
    );
  }

  // ---------- storage ----------

  /** Writes a lane's buffered events as one encrypted chunk. Call inside the session lock. */
  private async flushLane(taskId: string, userId: string): Promise<void> {
    const lane = this.lanes.get(taskId)?.get(userId);
    if (!lane || lane.buffer.length === 0) return;
    if (lane.nextSeq === null) {
      const [last] = await this.db
        .select({ seq: sql<number | null>`max(${transcriptChunks.seq})` })
        .from(transcriptChunks)
        .where(and(eq(transcriptChunks.taskId, taskId), eq(transcriptChunks.userId, userId)));
      lane.nextSeq = (last?.seq ?? -1) + 1;
    }
    const events = lane.buffer.slice();
    await this.db.insert(transcriptChunks).values({
      taskId,
      userId,
      seq: lane.nextSeq,
      dataEnc: this.enc.encrypt(JSON.stringify(compactLaneEvents(events))),
    });
    lane.nextSeq += 1;
    lane.buffer.splice(0, events.length);
  }

  private async flushTask(taskId: string): Promise<void> {
    for (const userId of this.lanes.get(taskId)?.keys() ?? []) await this.flushLane(taskId, userId);
  }

  async flushAll(): Promise<void> {
    for (const taskId of [...this.lanes.keys()]) {
      const lanes = this.lanes.get(taskId);
      if ([...(lanes?.values() ?? [])].some((l) => l.buffer.length))
        await this.withLock(taskId, () => this.flushTask(taskId));
    }
  }

  /** Deletes transcript chunks older than each org's retention (90 days unless set). */
  async sweepRetention(): Promise<number> {
    const result = await this.db.execute(sql`
      delete from transcript_chunks tc
      using tasks s, workspaces w, orgs o
      where tc.task_id = s.id and s.workspace_id = w.id and w.org_id = o.id
        and tc.created_at < now() - make_interval(days => o.transcript_retention_days)
    `);
    // The journal tells the same story: it is kept exactly as long.
    const journal = await this.db.execute(sql`
      delete from journal_events je
      using workspaces w, orgs o
      where je.workspace_id = w.id and w.org_id = o.id
        and je.created_at < now() - make_interval(days => o.transcript_retention_days)
    `);
    // An ended session's final diff is code too: it goes when its transcripts would.
    const diffs = await this.db.execute(sql`
      update tasks s set final_diff_enc = null
      from workspaces w, orgs o
      where s.workspace_id = w.id and w.org_id = o.id
        and s.final_diff_enc is not null and s.ended_at is not null
        and s.ended_at < now() - make_interval(days => o.transcript_retention_days)
    `);
    return (
      ((result as unknown as { count?: number }).count ?? 0) +
      ((journal as unknown as { count?: number }).count ?? 0) +
      ((diffs as unknown as { count?: number }).count ?? 0)
    );
  }
}

/** What a lane event adds to a replay, or null for the noise (text deltas, progress). */
function laneLine(
  e: LaneEvent,
  denied: Set<string>,
): Pick<ReplayEvent, 'kind' | 'summary' | 'detail' | 'refs' | 'data'> | null {
  const ev = e as unknown as Record<string, unknown> & { type: string };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (ev.type) {
    case 'user':
      return {
        kind: 'lane.prompt',
        summary: str(ev['text']).slice(0, 300),
        detail: null,
        refs: {},
        data: null,
      };
    case 'turn_start':
      return {
        kind: 'lane.turn_start',
        summary: `Turn started on ${str(ev['model'])}`,
        detail: null,
        refs: {},
        data: { model: ev['model'] },
      };
    case 'route': {
      const d = (ev['decision'] ?? {}) as Record<string, unknown>;
      return {
        kind: 'lane.route',
        summary: `JevRouter → ${str(d['model'])} (${str(d['tier'])})`,
        detail: str(d['reason']) || null,
        refs: {},
        data: { model: d['model'], tier: d['tier'] },
      };
    }
    case 'tool_start':
      return {
        kind: 'lane.tool',
        summary: str(ev['summary']) || str(ev['name']),
        detail: null,
        refs: { toolId: str(ev['id']) },
        data: { name: ev['name'] },
      };
    case 'tool_end':
      // Done, or declined (the "Denied" line already says so).
      return ev['ok'] || denied.has(str(ev['id']))
        ? null
        : {
            kind: 'lane.tool_failed',
            summary: 'A tool call failed',
            detail: str(ev['output']).slice(0, 500) || null,
            refs: { toolId: str(ev['id']) },
            data: null,
          };
    case 'approval': {
      const r = (ev['request'] ?? {}) as Record<string, unknown>;
      return {
        kind: 'lane.approval',
        summary: `Asked: ${str(r['title'])}`,
        detail: str(r['detail']).slice(0, 500) || null,
        refs: { toolId: str(r['id']) },
        data: null,
      };
    }
    case 'approval_resolved':
      if (!ev['approved']) denied.add(str(ev['id']));
      return {
        kind: 'lane.approval_resolved',
        summary: ev['approved'] ? 'Approved' : 'Denied',
        detail: null,
        refs: { toolId: str(ev['id']) },
        data: { approved: ev['approved'] },
      };
    case 'turn_end':
      return {
        kind: 'lane.turn_end',
        summary: `Turn ${str(ev['reason'])}${typeof ev['cost'] === 'number' && ev['cost'] > 0 ? ` · $${(ev['cost'] as number).toFixed(4)}` : ''}`,
        detail: str(ev['error']).slice(0, 500) || null,
        refs: {},
        data: { reason: ev['reason'], cost: ev['cost'] },
      };
    default:
      return null;
  }
}
