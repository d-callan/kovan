import { z } from 'zod';
import type { ProjectMessage } from './projects.js';
import type { DiscoveryMessage } from './discoveries.js';
import { OrgRoleSchema } from './org.js';
import { RoleSchema } from './roles.js';
import type { Activity, Comment, Handoff, Memory, Outcome, Plan } from './collab.js';
import type { Subagent } from './git.js';
import type { Learning, MentionReply, MentionStatus } from './agents.js';
import {
  LaneEventSchema,
  type LaneEvent,
  type LaneTranscript,
  type Task,
  type TaskApproval,
} from './sessions.js';

// ---------- REST shapes shared by the Brain server and the desktop app ----------

export const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  emailVerified: z.boolean(),
  avatarUrl: z.string().nullable(),
  githubLogin: z.string().nullable(),
  onboarding: z.record(z.string(), z.boolean()),
  errorReports: z.boolean(),
});
export type User = z.infer<typeof UserSchema>;

/**
 * The `avatarUrl` of someone who picked Kovan's own picture (their initials on the dark theme)
 * over a sign-in provider's photo. Signing in again doesn't bring the provider's photo back.
 */
export const KOVAN_AVATAR = 'kovan:dark';

export const OrgSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: OrgRoleSchema,
});
export type Org = z.infer<typeof OrgSchema>;

/**
 * How a workspace works: one person with their agents (solo), people together (team), or
 * whichever fits who is in it (adaptive: solo while one person is a member, team after).
 */
export const WorkspaceModeSchema = z.enum(['solo', 'team', 'adaptive']);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

/** What a workspace acts as now, from its mode and how many people (not AI teammates) are in it. */
export function effectiveMode(mode: WorkspaceMode, people: number): 'solo' | 'team' {
  if (mode === 'adaptive') return people <= 1 ? 'solo' : 'team';
  return mode;
}

/**
 * A plugin the workspace's owner suggests: members see "Install" for it, nothing installs by
 * itself. It comes from git (a URL or GitHub's owner/repo), optionally a folder and a ref.
 */
export const PluginRecommendationSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  source: z.string().trim().min(1).max(500),
  path: z.string().trim().max(300).default(''),
  ref: z.string().trim().max(200).default(''),
  description: z.string().max(300).default(''),
});
export type PluginRecommendation = z.infer<typeof PluginRecommendationSchema>;

export const OthersAgentsSchema = z.enum(['owners', 'editors']);
export type OthersAgents = z.infer<typeof OthersAgentsSchema>;

export const WorkspaceSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  name: z.string(),
  /** Normalised remote, e.g. "github.com/owner/repo"; null for repos without a remote. */
  repoUrl: z.string().nullable(),
  defaultBranch: z.string(),
  color: z.string().nullable(),
  autoGitSync: z.boolean(),
  /** Who last turned automatic Git sync on or off (a name), and when. */
  gitSyncChangedBy: z.string().nullable().default(null),
  gitSyncChangedAt: z.string().nullable().default(null),
  /** USD a month the workspace's agents may spend together; null: no limit. */
  agentMonthlyLimit: z.number().nullable(),
  /**
   * Who may answer or steer an agent that isn't theirs (approve its commands, give it work):
   * its owners only, or every editor too. An agent's own person always may.
   */
  othersAgents: OthersAgentsSchema.default('owners'),
  mode: WorkspaceModeSchema,
  /** Plugins the owner suggests to members. */
  recommendedPlugins: z.array(PluginRecommendationSchema).default([]),
  role: RoleSchema,
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const MemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  githubLogin: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  role: RoleSchema,
  /** A person, or an AI teammate. */
  kind: z.enum(['human', 'agent']),
  /** Shown to the workspace's owners only. */
  email: z.string().nullable().optional(),
});
export type Member = z.infer<typeof MemberSchema>;

export const InviteSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  githubLogin: z.string().nullable(),
  email: z.string().nullable(),
  role: RoleSchema,
  createdAt: z.string(),
  /** The invite link, given once to whoever made the invite (to send it themselves). */
  link: z.string().nullable().optional(),
});
export type Invite = z.infer<typeof InviteSchema>;

/** What an invite link shows before anyone signs in. */
export interface InviteLookup {
  status: 'pending' | 'accepted' | 'revoked';
  workspaceName: string;
  repoUrl: string | null;
  inviterName: string | null;
  role: z.infer<typeof RoleSchema>;
  /** Who it was sent to (an email address or a GitHub username), as the inviter typed it. */
  sentTo: string;
}

export const CreateWorkspaceSchema = z.object({
  orgId: z.string(),
  name: z.string().trim().min(1).max(80),
  /** Any form of the remote; stored normalised ("github.com/owner/repo") so clones match. */
  repoUrl: z
    .string()
    .max(300)
    .nullable()
    .transform((v) => (v === null ? null : (normalizeRepoUrl(v) ?? v))),
  defaultBranch: z.string().trim().min(1).max(200).default('main'),
});

/**
 * What a workspace API key may do: `read` the workspace, `dispatch` work (start sessions, set
 * up work), `control` running work (stop, steer), `machine`: be
 * a machine connector that runs agents: register, report in, take its work.
 */
export const API_KEY_SCOPES = ['read', 'dispatch', 'control', 'machine'] as const;
export const ApiKeyScopeSchema = z.enum(API_KEY_SCOPES);
export type ApiKeyScope = z.infer<typeof ApiKeyScopeSchema>;

/** A workspace API key, without its secret (shown once, when it is made). */
export const ApiKeySchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  /** The start of the key, to tell keys apart: `kv_live_ab12cd…`. */
  prefix: z.string(),
  scopes: z.array(ApiKeyScopeSchema),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

export const CreateApiKeySchema = z.object({
  name: z.string().trim().min(1).max(60),
  scopes: z
    .array(ApiKeyScopeSchema)
    .min(1)
    .transform((s) => [...new Set(s)]),
});

// ---------- machine connectors that run agents ----------

/** An agent CLI a machine has, and whether it is signed in and ready. */
export const MachineAgentSchema = z.object({
  name: z.string().trim().min(1).max(40),
  version: z.string().max(80).nullable().default(null),
  ready: z.boolean().default(true),
  /** The agent is present in the machine owner's runnable execution order. */
  works: z.boolean().default(false),
  /** Models explicitly configured for this harness on the machine; account details stay local. */
  models: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  /** The harness can resume a persistent session — required for planning-mode participation. */
  resume: z.boolean().default(false),
});

/** A checkout a machine holds: which repository, and where. */
export const MachineRepoSchema = z.object({
  /** Any form of the remote; stored normalised like a workspace's. */
  remote: z.string().max(300),
  path: z.string().min(1).max(500),
});

const ConnectorInstanceIdSchema = z.string().trim().min(1).max(80);

export const RegisterMachineSchema = z.object({
  name: z.string().trim().min(1).max(60),
  platform: z.string().trim().min(1).max(40),
  /** Connector version reporting for this machine. */
  connectorVersion: z.string().trim().min(1).max(40).nullable().default(null),
  /** How many runs it takes at once. */
  slots: z.number().int().min(1).max(32).default(2),
  agents: z.array(MachineAgentSchema).max(20).default([]),
  repos: z.array(MachineRepoSchema).max(50).default([]),
  connectorInstanceId: ConnectorInstanceIdSchema.optional(),
});

/** A machine's report; what it leaves out stays as it was. */
export type MachineAgent = z.infer<typeof MachineAgentSchema>;

export const MachineHeartbeatSchema = z.object({
  connectorVersion: z.string().trim().min(1).max(40).nullable().optional(),
  slots: z.number().int().min(1).max(32).optional(),
  agents: z.array(MachineAgentSchema).max(20).optional(),
  repos: z.array(MachineRepoSchema).max(50).optional(),
  /** Machine run assignments whose agent process is actively running on the machine right now. */
  activeRuns: z.array(z.string().uuid()).max(32).optional(),
  /** Discovery experiment runs whose shell process is actively running on the machine right now. */
  activeExperimentRuns: z.array(z.string().uuid()).max(32).optional(),
  connectorInstanceId: ConnectorInstanceIdSchema.optional(),
});

export const MachineRunClaimSchema = z.object({
  connectorInstanceId: ConnectorInstanceIdSchema.optional(),
});

export const MachineRunReportSchema = z.object({
  outcome: z.enum(['started', 'failed', 'cancelled']),
  attempt: z.number().int().positive().optional(),
  error: z.string().max(1000).optional(),
  processId: z.string().max(200).nullable().optional(),
  connectorInstanceId: ConnectorInstanceIdSchema.optional(),
});

export const MachineRunReplySchema = z.object({
  text: z.string().trim().min(1).max(20000),
  connectorInstanceId: ConnectorInstanceIdSchema.optional(),
});

export const MachineSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  platform: z.string(),
  slots: z.number(),
  /** Tasks assigned to it that are still active. */
  running: z.number(),
  agents: z.array(MachineAgentSchema),
  repos: z.array(z.object({ remote: z.string(), path: z.string() })),
  /** Heard from in the last 90 seconds (it reports every 30). */
  online: z.boolean(),
  lastSeenAt: z.string(),
  createdAt: z.string(),
  /** The API key it reports with. */
  keyName: z.string().nullable(),
  /** The person whose connector owns this machine. Personal machines run only their owner's work. */
  ownerId: z.string(),
  ownerName: z.string().nullable(),
  /** Personal machines are owner-only; shared machines will require explicit operator grants. */
  access: z.enum(['personal', 'shared']).default('personal'),
  connectorVersion: z.string().nullable().default(null),
  activeConnectorInstanceId: z.string().nullable().default(null),
  /** Registered for one workspace, or for the whole organization (it serves them all). */
  scope: z.enum(['workspace', 'organization']).default('workspace'),
});
export type Machine = z.infer<typeof MachineSchema>;

export interface MachineRunRequirements {
  harness?: string | null;
  model?: string | null;
  resume?: boolean;
  executable?: boolean;
}

export function machineCapabilityProblem(
  machine: Machine,
  requirements: MachineRunRequirements,
): string | null {
  const harness = requirements.harness ?? null;
  const model = requirements.model ?? null;
  const resume = requirements.resume === true;
  const executable = requirements.executable === true;
  if (!harness && !resume && !executable) return null;
  if (harness) {
    const agent = machine.agents.find((a) => a.name === harness);
    if (!agent) return `${machine.name} does not advertise ${harness}.`;
    if (!agent.ready) return `${machine.name} does not have a ready ${harness} account.`;
    if (!agent.works) return `${machine.name} does not have ${harness} configured for work.`;
    if (model && !agent.models.includes(model))
      return `${machine.name} does not have ${harness} configured with model ${model}.`;
    if (resume && !agent.resume) return `${machine.name} cannot resume ${harness} planning lanes.`;
    return null;
  }
  const runnable = machine.agents.filter((a) => a.ready && a.works);
  if (executable && runnable.length === 0)
    return `${machine.name} has no ready harness configured for work.`;
  if (resume && !runnable.some((a) => a.resume))
    return `${machine.name} has no configured resumable planning harness.`;
  return null;
}

/** Where work runs: a machine's id, or "auto" for the least busy one holding the repository. */
export const MachineChoiceSchema = z.union([z.string().uuid(), z.literal('auto')]);

/** What other systems can hear about a workspace, by webhook or from its event stream. */
export const WORKSPACE_EVENTS = [
  'task.started',
  'task.finished',
  'task.failed',
  'approval.requested',
  'pr.opened',
  'pr.merged',
] as const;
export const WorkspaceEventTypeSchema = z.enum(WORKSPACE_EVENTS);
export type WorkspaceEventType = z.infer<typeof WorkspaceEventTypeSchema>;

/**
 * One event. `id` is a cursor: the stream continues after it (`?since=<id>`), and a webhook
 * receiver can drop an id it has already seen.
 */
export const WorkspaceEventSchema = z.object({
  id: z.string(),
  type: z.union([WorkspaceEventTypeSchema, z.literal('ping')]),
  workspaceId: z.string(),
  createdAt: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type WorkspaceEvent = z.infer<typeof WorkspaceEventSchema>;

export const WebhookSchema = z.object({
  id: z.string().uuid(),
  url: z.string(),
  /** Empty: every event. */
  events: z.array(WorkspaceEventTypeSchema),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  /** The newest delivery, to see at a glance whether it works. */
  last: z
    .object({
      status: z.enum(['pending', 'delivered', 'failed']),
      code: z.number().nullable(),
      at: z.string(),
    })
    .nullable(),
});
export type Webhook = z.infer<typeof WebhookSchema>;

export const CreateWebhookSchema = z.object({
  url: z.string().trim().url().max(500),
  events: z
    .array(WorkspaceEventTypeSchema)
    .default([])
    .transform((e) => [...new Set(e)]),
});

export const WebhookDeliverySchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  eventId: z.string().nullable(),
  status: z.enum(['pending', 'delivered', 'failed']),
  attempts: z.number(),
  lastCode: z.number().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
});
export type WebhookDelivery = z.infer<typeof WebhookDeliverySchema>;

export const UpdateWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    defaultBranch: z.string().trim().min(1).max(200),
    color: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .nullable(),
    autoGitSync: z.boolean(),
    agentMonthlyLimit: z.number().min(0.01).max(100_000).nullable(),
    othersAgents: OthersAgentsSchema,
    mode: WorkspaceModeSchema,
    recommendedPlugins: z.array(PluginRecommendationSchema).max(30),
  })
  .partial();

export const CreateInviteSchema = z
  .object({
    githubLogin: z
      .string()
      .trim()
      .regex(/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i, 'Not a valid GitHub username')
      .optional(),
    email: z.string().trim().email().optional(),
    role: RoleSchema,
  })
  .refine((v) => v.githubLogin || v.email, 'Give a GitHub username or an email');

export const ErrorReportSchema = z.object({
  message: z.string().max(2000),
  stack: z.string().max(20_000).nullable(),
  source: z.enum(['main', 'renderer']),
  appVersion: z.string().max(50),
  platform: z.string().max(50),
});

/** Turns any git remote into "host/owner/repo" so clones of the same repo match. */
export function normalizeRepoUrl(remote: string): string | null {
  const trimmed = remote
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(trimmed);
  if (scp) return `${scp[1]!.toLowerCase()}/${scp[2]}`;
  // Already "host/owner/repo", the form Kovan stores.
  const bare = /^([\w-]+(?:\.[\w-]+)+)\/([^\s:]+\/[^\s:]+)$/.exec(trimmed);
  if (bare) return `${bare[1]!.toLowerCase()}/${bare[2]}`;
  try {
    const url = new URL(trimmed);
    if (!url.hostname) return null;
    return `${url.hostname.toLowerCase()}${url.pathname}`;
  } catch {
    return null;
  }
}

// ---------- the phone asks the person's own desktop ----------

/**
 * Work only a desktop can do (it runs the agents and has the checkout), asked for from the
 * phone: the server hands it to one of the person's own machines, which reports back.
 */
export const DeskActionSchema = z.discriminatedUnion('kind', [
  /** Take over a teammate's lane: this person's agent continues their work. */
  z.object({ kind: z.literal('takeover'), taskId: z.string().uuid(), laneUserId: z.string() }),
  /** Pick up work handed to this person. */
  z.object({
    kind: z.literal('continue'),
    handoffId: z.string().uuid(),
    taskId: z.string().uuid(),
  }),
  /** Hand this person's own lane to a teammate. */
  z.object({ kind: z.literal('handoff'), taskId: z.string().uuid(), toUserId: z.string() }),
  /**
   * A prompt for this person's own agent in a task: a new turn when it is idle (joining the
   * execution room with a lane first if they have none), guidance when it is working.
   */
  z.object({
    kind: z.literal('prompt'),
    taskId: z.string().uuid(),
    text: z.string().trim().min(1).max(10_000),
  }),
]);
export type DeskAction = z.infer<typeof DeskActionSchema>;

export interface DeskRequest {
  id: string;
  action: DeskAction;
  createdAt: string;
}

export const DeskResultSchema = z.object({
  ok: z.boolean(),
  message: z.string().max(500),
});

// ---------- Realtime (WebSocket) protocol ----------

export const PresenceStatusSchema = z.enum(['active', 'idle']);

export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    token: z.string(),
    machineId: z.string().max(100),
    clientVersion: z.string().max(50),
    /** A phone watches and answers but runs no agents, so it doesn't count as a machine. */
    client: z.enum(['desktop', 'mobile']).default('desktop'),
  }),
  z.object({
    type: z.literal('subscribe'),
    workspaceId: z.string(),
    /** Where this app left off (after a reconnect): what it missed is sent again, in order. */
    since: z.object({ epoch: z.string().max(64), seq: z.number().int().min(0) }).optional(),
  }),
  z.object({ type: z.literal('unsubscribe'), workspaceId: z.string() }),
  /** "Are you there?": apps that can't see WebSocket pings (phones) check the line this way. */
  z.object({ type: z.literal('ping') }),
  z.object({
    type: z.literal('presence'),
    status: PresenceStatusSchema,
    /** The workspace this machine has open, if any. */
    workspaceId: z.string().nullable(),
  }),
  /** Follow a task live; the server answers with a snapshot, then streams execution-room changes. */
  z.object({ type: z.literal('task.subscribe'), taskId: z.string() }),
  z.object({ type: z.literal('task.unsubscribe'), taskId: z.string() }),
  /** New events from the sender's own lane (their agent, on their machine). */
  z.object({
    type: z.literal('lane.events'),
    taskId: z.string(),
    events: z.array(LaneEventSchema).min(1).max(500),
    /** Repo-relative paths this batch changed. */
    touched: z.array(z.string().max(500)).max(200).default([]),
    /** An AI teammate's lane this machine runs, instead of the sender's own. */
    agentId: z.string().uuid().optional(),
  }),
  /** Guidance for a running lane, delivered by the owner's machine (on the owner's account). */
  z.object({
    type: z.literal('lane.steer'),
    taskId: z.string(),
    laneUserId: z.string(),
    id: z.string().max(100),
    text: z.string().min(1).max(10_000),
  }),
  /** An answer to a lane's approval card; the first valid one wins. */
  z.object({
    type: z.literal('approval.answer'),
    taskId: z.string(),
    laneUserId: z.string(),
    requestId: z.string().max(200),
    approved: z.boolean(),
  }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export const PresenceEntrySchema = z.object({
  userId: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  status: PresenceStatusSchema,
  /** True when one of this person's machines has this workspace open. */
  inWorkspace: z.boolean(),
});
export type PresenceEntry = z.infer<typeof PresenceEntrySchema>;

export type ServerMessage =
  | { type: 'welcome'; user: User }
  | { type: 'error'; code: string; message: string }
  | { type: 'pong' }
  | { type: 'presence'; workspaceId: string; online: PresenceEntry[] }
  /**
   * Following a workspace now. Its changes carry `seq` from here on; `resync`: some of what
   * was missed is gone (or the server restarted), so its state must be read again.
   */
  | {
      type: 'subscribed';
      workspaceId: string;
      epoch: string;
      seq: number;
      replayed: number;
      /** High-water mark before replay began; a dropped replay resumes from here. */
      replayBase?: number;
      resync: boolean;
    }
  /** Not from the server: an app reloads one workspace's state after a resync. */
  | { type: 'resync'; workspaceId: string }
  /** Your role in a workspace changed; null means you were removed. */
  | { type: 'membership'; workspaceId: string; role: z.infer<typeof RoleSchema> | null }
  | { type: 'workspace'; workspace: Workspace }
  | { type: 'members'; workspaceId: string }
  /** An ended task was deleted for good: it is gone from every list. */
  | { type: 'task.deleted'; workspaceId: string; taskId: string }
  | { type: 'user'; user: User }
  /** A task in a subscribed workspace changed (board cards, alerts). */
  | { type: 'task'; task: Task }
  | {
      type: 'task.snapshot';
      task: Task;
      lanes: LaneTranscript[];
      approvals: TaskApproval[];
    }
  | { type: 'lane.events'; taskId: string; userId: string; events: LaneEvent[] }
  /** Someone's machine sent a newer view of the task's changes (read them with a GET). */
  | { type: 'task.changes'; taskId: string; userId: string; updatedAt: string }
  | { type: 'approval'; approval: TaskApproval }
  | { type: 'plan'; workspaceId: string; plan: Plan }
  | { type: 'comment'; comment: Comment }
  /** A message in a project's durable conversation. */
  | { type: 'project.message'; message: ProjectMessage }
  /** A message in a discovery's durable conversation. */
  | { type: 'discovery.message'; message: DiscoveryMessage }
  /** A discovery artifact changed; application shells reload the discovery home. */
  | {
      type: 'discovery.changed';
      discoveryId: string;
      artifact:
        | 'discovery'
        | 'participants'
        | 'note'
        | 'questions'
        | 'decisions'
        | 'experiment-proposals'
        | 'agent-requests'
        | 'experiment-runs';
    }
  | { type: 'project.agent-request'; projectId: string }
  /** The project's plan document gained a revision. */
  | { type: 'project.plan'; projectId: string; revision: number }
  /** The project's graduation state or mode changed. */
  | { type: 'project.graduation'; projectId: string }
  /** The project's task list changed outside an individual task update. */
  | { type: 'project.tasks'; projectId: string }
  | { type: 'memory'; memory: Memory }
  | { type: 'activity'; workspaceId: string; activity: Activity }
  | {
      type: 'steer';
      taskId: string;
      laneUserId: string;
      id: string;
      fromUserId: string;
      fromName: string;
      text: string;
      /** An AI teammate called in with @: the conversation it was called into. */
      mention?: { context: string | null; reply: MentionReply };
    }
  /** A teammate you called in with @ is working on it, or answered: for your conversation. */
  | {
      type: 'teammate.reply';
      taskId: string;
      agentId: string;
      name: string;
      requestId: string;
      status: MentionStatus;
      text: string | null;
      /** What it was asked (with `working`), when the call came from another device. */
      asked: string | null;
    }
  | { type: 'handoff'; workspaceId: string; handoff: Handoff }
  | { type: 'outcome'; workspaceId: string; outcome: Outcome }
  | { type: 'subagent'; workspaceId: string; subagent: Subagent }
  | { type: 'learning'; workspaceId: string; learning: Learning }
  /** To the person's desktops: work asked for from their phone (claim it, then do it). */
  | { type: 'desk'; request: DeskRequest }
  /** To all the person's apps: how a desk request ended. */
  | { type: 'desk.done'; id: string; ok: boolean; message: string };

// ---------- usage ----------

export const UsageReportSchema = z.object({
  workspaceId: z.string().uuid().nullable(),
  conversationId: z.string().max(100),
  records: z
    .array(
      z.object({
        model: z.string().max(200),
        kind: z.enum(['model', 'routing']),
        promptTokens: z.number().int().min(0),
        completionTokens: z.number().int().min(0),
        cachedTokens: z.number().int().min(0),
        cost: z.number().min(0).max(1000),
        estimated: z.boolean(),
      }),
    )
    .min(1)
    .max(200),
});
export type UsageReport = z.infer<typeof UsageReportSchema>;

export interface UsageSummary {
  days: number;
  total: number;
  calls: number;
  byModel: {
    model: string;
    cost: number;
    calls: number;
    promptTokens: number;
    completionTokens: number;
  }[];
  byWorkspace: { workspaceId: string | null; name: string | null; cost: number }[];
  byDay: { day: string; cost: number }[];
}

/** What deleting an account does, worked out before anything changes (and shown first). */
export interface AccountDeletionPlan {
  /** Workspaces nobody else is in: deleted with everything in them. */
  deleted: { id: string; name: string }[];
  /** Workspaces others are in: they stay; `owner` is who becomes owner when you were the last. */
  kept: { id: string; name: string; owner: { id: string; name: string } | null }[];
  /** Orgs that go (nothing and nobody left) or stay with a new owner. */
  orgsDeleted: { id: string; name: string }[];
  orgsKept: { id: string; name: string; owner: { id: string; name: string } | null }[];
}
