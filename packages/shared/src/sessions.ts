import { z } from 'zod';

/** At most this many people work in a task with their own agent (watchers don't count). */
export const MAX_TASK_AGENTS = 20;

export const TaskRoomStatusSchema = z.enum(['active', 'ended']);

/** The durable user-facing lifecycle of the task, separate from its execution room. */
export const TASK_LIFECYCLE_STATES = [
  'draft',
  'ready',
  'active',
  'review',
  'done',
  'archived',
] as const;
export const TaskLifecycleStateSchema = z.enum(TASK_LIFECYCLE_STATES);
export type TaskLifecycleState = z.infer<typeof TaskLifecycleStateSchema>;

/**
 * Deliberate lifecycle moves. Review sits between active work and completion; archive is a
 * terminal visibility state for finished or rejected work, while done work can reopen into
 * review honestly. A draft can be archived directly because rejecting it is a review decision,
 * not execution completion.
 */
const TASK_LIFECYCLE_MOVES: Record<TaskLifecycleState, readonly TaskLifecycleState[]> = {
  draft: ['ready', 'archived'],
  ready: ['draft', 'active'],
  active: ['ready', 'review'],
  review: ['active', 'done'],
  done: ['review', 'archived'],
  archived: [],
};

/** Whether a durable task may move between lifecycle states (staying put is always allowed). */
export function canMoveTaskLifecycle(from: TaskLifecycleState, to: TaskLifecycleState): boolean {
  return from === to || TASK_LIFECYCLE_MOVES[from].includes(to);
}

/** What a lane's agent is doing right now. */
/** waiting: an approval card; awaiting: stopped (usage limit, gone) until someone takes over. */
export const LaneStateSchema = z.enum(['idle', 'running', 'waiting', 'awaiting']);
export type LaneState = z.infer<typeof LaneStateSchema>;

export const ParticipantSchema = z.object({
  userId: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  /** "join": their own lane and agent. "watch": read-only, but visible to everyone. */
  mode: z.enum(['join', 'watch']),
  /** Who runs their agent ("kovan", "claude-code", "codex") and on which model. */
  harness: z.string().nullable(),
  model: z.string().nullable(),
  state: LaneStateSchema,
  joinedAt: z.string(),
  /** Why the lane is awaiting takeover, when it is. */
  awaitingReason: z.string().nullable(),
  /** The lane's last checkpoint snapshot (a commit on the person's remote, under a shadow ref). */
  snapshotAt: z.string().nullable(),
  snapshotSha: z.string().nullable(),
  snapshotRef: z.string().nullable(),
  /** Why their checkout stopped syncing or their lane is paused, when it has. */
  paused: z.string().nullable(),
  /** An AI teammate's lane, and whose machine runs it (and pays). */
  kind: z.enum(['human', 'agent']),
  hostId: z.string().nullable(),
  hostName: z.string().nullable(),
});
export type Participant = z.infer<typeof ParticipantSchema>;

export const MACHINE_RUN_STATUSES = [
  'queued',
  'claimed',
  'running',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export const MachineRunStatusSchema = z.enum(MACHINE_RUN_STATUSES);
export type MachineRunStatus = z.infer<typeof MachineRunStatusSchema>;

/** One instruction run assigned to a connector machine. Accounts and secrets stay on that machine. */
export const MachineRunSchema = z.object({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  machineId: z.string().uuid(),
  instructions: z.string().nullable(),
  harness: z.string().nullable(),
  model: z.string().nullable(),
  status: MachineRunStatusSchema,
  attempt: z.number().int(),
  /** The connector-local conversation/process/run id, when the harness exposes one. */
  processId: z.string().nullable(),
  claimedInstanceId: z.string().nullable(),
  endReason: z.string().nullable(),
  error: z.string().nullable(),
  /** Whether the connector's active-run lease is still fresh. */
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  claimedAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  runHeartbeatAt: z.string().nullable(),
  cancellationRequestedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export type MachineRun = z.infer<typeof MachineRunSchema>;

export const TaskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  projectId: z.string().nullable().default(null),
  /** Organization-scoped experiment this internal execution belongs to, when it does. */
  experimentId: z.string().nullable().optional(),
  /** task: implementation work; planning: a project's continuous planning presence. */
  kind: z.enum(['task', 'planning']).default('task'),
  title: z.string(),
  /** The durable brief for the work: what is in scope, and what done means. */
  detail: z.string().default(''),
  /** Other tasks in its project that must finish or be archived before this one starts. */
  dependsOn: z.array(z.string()).default([]),
  /** The person accountable for the work; in a draft, the proposed owner under review. */
  owner: z
    .object({ id: z.string(), name: z.string(), avatarUrl: z.string().nullable() })
    .nullable()
    .default(null),
  branch: z.string().nullable(),
  status: TaskRoomStatusSchema,
  /** The durable task lifecycle; `status` remains only the execution room's open/ended state. */
  taskState: TaskLifecycleStateSchema,
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  endedAt: z.string().nullable(),
  participants: z.array(ParticipantSchema),
  /** Repo-relative paths the agents changed in this task, newest first. */
  touchedFiles: z.array(z.string()),
  /** Lanes with a turn running now, and whose account each one uses. */
  running: z.array(z.object({ userId: z.string(), model: z.string().nullable() })),
  pendingApprovals: z.number(),
  cost: z.number(),
  /** Plan progress for the card: steps done of all steps. */
  plan: z.object({ done: z.number(), total: z.number() }),
  /** Where delegated task runs stand, for the board. */
  stepRuns: z.object({
    waiting: z.number(),
    running: z.number(),
    done: z.number(),
    failed: z.number(),
    blocked: z.number(),
    cancelled: z.number(),
  }),
  /** Steps waiting for a person's yes before an agent starts them. */
  taskApprovals: z.array(z.object({ stepId: z.string(), title: z.string(), reason: z.string() })),
  locks: z.array(z.object({ path: z.string(), userId: z.string() })),
  /** Actions cut off mid-flight that nobody has recorded yet. */
  unknownOutcomes: z.number(),
  /** Subagents still running or waiting to be integrated. */
  subagents: z.number(),
  pr: z
    .object({
      url: z.string(),
      number: z.number(),
      state: z.enum(['open', 'merged', 'closed']),
    })
    .nullable(),
  /** The issue the task works on; its pull request says it closes it. */
  issue: z.object({ number: z.number(), url: z.string().nullable() }).nullable().default(null),
  /** The registered machine running it, when one does, and its checkout there. */
  machine: z.object({ id: z.string(), name: z.string() }).nullable().default(null),
  worktreePath: z.string().nullable().default(null),
  /** The instruction run assigned to the machine, when instructions were supplied. */
  machineRun: MachineRunSchema.nullable().optional(),
  machineOnline: z.boolean().optional(),
  machineLastSeenAt: z.string().nullable().optional(),
});
export type Task = z.infer<typeof TaskSchema>;

export const StartTaskSchema = z
  .object({
    /** The project this work belongs to; omit only for legacy workspace-scoped sessions. */
    projectId: z.string().uuid().nullable().default(null),
    title: z.string().trim().min(1).max(120),
    /** The durable brief for the work; machine delegation uses it as the first instructions by default. */
    detail: z.string().trim().max(8000).default(''),
    branch: z.string().trim().min(1).max(200).nullable(),
    /**
     * New work is active by default because today's creation flow starts execution immediately.
     * Planning/decomposition surfaces may deliberately create draft or ready tasks instead.
     */
    taskState: z.enum(['draft', 'ready', 'active']).default('active'),
    /**
     * The issue to work on. Without a `url`, a GitHub workspace's issue page is used, e.g.
     * https://github.com/owner/repo/issues/12.
     */
    issue: z
      .object({
        number: z.number().int().positive(),
        url: z
          .string()
          .url()
          .max(500)
          .refine((u) => u.startsWith('https://'), 'Must be an https address')
          .optional(),
      })
      .nullable()
      .default(null),
    /** The first work instructions for an assigned machine connector. */
    instructions: z.string().trim().min(1).max(8000).nullable().default(null),
    /** The machine-side harness/model the first instructions should run with, when configured there. */
    machineHarness: z.string().trim().min(1).max(40).nullable().default(null),
    machineModel: z.string().trim().min(1).max(200).nullable().default(null),
    /** Run it on a registered machine: its id, or "auto" to let Kovan choose. */
    machine: z
      .union([z.string().uuid(), z.literal('auto')])
      .nullable()
      .default(null),
  })
  .refine((input) => !input.machineModel || input.machineHarness, {
    message: 'machineModel requires machineHarness',
    path: ['machineModel'],
  });

export const DelegateMachineSchema = z
  .object({
    /** A person's explicit decision to start even though unfinished dependencies still block it. */
    overrideDependencies: z.boolean().default(false),
    /** The first instructions the machine connector executes for this task. */
    instructions: z.string().trim().min(1).max(8000),
    /** The machine-side harness/model the instructions should run with; null uses the machine's normal choice. */
    machineHarness: z.string().trim().min(1).max(40).nullable().default(null),
    machineModel: z.string().trim().min(1).max(200).nullable().default(null),
    /** Run it on one of the caller's registered machines, or let Kovan choose the least busy one. */
    machine: z.union([z.string().uuid(), z.literal('auto')]),
  })
  .refine((input) => !input.machineModel || input.machineHarness, {
    message: 'machineModel requires machineHarness',
    path: ['machineModel'],
  });
export type DelegateMachine = z.infer<typeof DelegateMachineSchema>;

export const JoinTaskSchema = z.object({
  mode: z.enum(['join', 'watch']),
  harness: z.string().max(40).nullable().default(null),
  model: z.string().max(200).nullable().default(null),
  /** A person's explicit decision to pick the task up before its dependencies finish. */
  overrideDependencies: z.boolean().default(false),
});

export const EndTaskSchema = z.object({
  /** The final diff, from the machine that ends execution. */
  diff: z.string().max(400_000).nullable().default(null),
});

export const UpdateTaskLifecycleSchema = z.object({
  state: TaskLifecycleStateSchema,
});
export type UpdateTaskLifecycle = z.infer<typeof UpdateTaskLifecycleSchema>;

/** Reassigns accountability for accepted work; ownership itself never grants execution authority. */
export const UpdateTaskOwnerSchema = z.object({
  ownerId: z.string().uuid().nullable(),
});
export type UpdateTaskOwner = z.infer<typeof UpdateTaskOwnerSchema>;

/** A person-reviewed draft proposal: its scope text and the tasks that must finish first. */
export const UpdateTaskDraftSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    detail: z.string().trim().max(8000),
    dependsOn: z.array(z.string().uuid()).max(20),
    /** The proposed accountable person; null means the proposal leaves ownership open. */
    ownerId: z.string().uuid().nullable(),
  })
  .check((ctx) => {
    const dependsOn = ctx.value.dependsOn;
    if (new Set(dependsOn).size !== dependsOn.length)
      ctx.issues.push({
        code: 'custom',
        path: ['dependsOn'],
        message: 'A draft cannot list the same dependency twice.',
        input: dependsOn,
      });
  });
export type UpdateTaskDraft = z.infer<typeof UpdateTaskDraftSchema>;

/**
 * Merges other draft proposals into the draft named by the route. Title, detail and owner are
 * whole-proposal replacements so the person reviewing the merge decides the combined scope.
 */
export const MergeTaskDraftsSchema = z
  .object({
    sourceIds: z.array(z.string().uuid()).min(1).max(19),
    title: z.string().trim().min(1).max(120),
    detail: z.string().trim().max(8000),
    ownerId: z.string().uuid().nullable(),
  })
  .check((ctx) => {
    const sourceIds = ctx.value.sourceIds;
    if (new Set(sourceIds).size !== sourceIds.length)
      ctx.issues.push({
        code: 'custom',
        path: ['sourceIds'],
        message: 'A draft cannot be merged into the same task twice.',
        input: sourceIds,
      });
  });
export type MergeTaskDrafts = z.infer<typeof MergeTaskDraftsSchema>;

/** A machine's view of a live task's changes: everything since the base branch, new files too. */
export const TaskChangesInputSchema = z.object({
  diff: z.string().max(400_000).nullable(),
  /** The commit the checkout sits on, for comments pinned to its lines. */
  commit: z.string().max(64).nullable().default(null),
});

export interface TaskChanges {
  userId: string;
  userName: string;
  diff: string | null;
  commit: string | null;
  updatedAt: string;
}

/** The approval card a lane's agent is waiting on; any editor may answer, first answer wins. */
export const TaskApprovalSchema = z.object({
  taskId: z.string(),
  laneUserId: z.string(),
  requestId: z.string(),
  tool: z.string(),
  kind: z.string(),
  title: z.string(),
  detail: z.string(),
  status: z.enum(['pending', 'approved', 'denied', 'expired']),
  answeredBy: z.string().nullable(),
  /** Who answered, by name, on the answer itself (so the lane can say it). */
  answeredByName: z.string().nullable().default(null),
  createdAt: z.string(),
});
export type TaskApproval = z.infer<typeof TaskApprovalSchema>;

/**
 * One event of a lane's agent: the desktop app's conversation events (prompt, turn start/end,
 * text, reasoning, tool rows, approvals, usage). The server reads a few fields and passes the
 * rest through.
 */
export const LaneEventSchema = z.object({ type: z.string().max(40) }).passthrough();
export type LaneEvent = z.infer<typeof LaneEventSchema>;

export interface LaneTranscript {
  userId: string;
  events: LaneEvent[];
}
