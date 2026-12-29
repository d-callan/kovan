import type { ApiKeyScope, CheckResult, PluginRecommendation } from '@kovan/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const users = pgTable(
  'users',
  {
    id: id(),
    name: text('name').notNull(),
    email: text('email'),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    avatarUrl: text('avatar_url'),
    githubLogin: text('github_login'),
    onboarding: jsonb('onboarding').$type<Record<string, boolean>>().notNull().default({}),
    errorReports: boolean('error_reports').notNull().default(true),
    /** The language the person chose in an app ("tr"), for emails and pushes; null: not said. */
    locale: text('locale'),
    lastVerificationSentAt: timestamp('last_verification_sent_at', { withTimezone: true }),
    /**
     * "agent": an AI teammate; "service": what a workspace API key acts as. Neither has
     * identities, so neither can ever sign in.
     */
    kind: text('kind', { enum: ['human', 'agent', 'service'] })
      .notNull()
      .default('human'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('users_email_unique').on(sql`lower(${t.email})`),
    uniqueIndex('users_github_login_unique').on(sql`lower(${t.githubLogin})`),
  ],
);

/** A way to sign in: an OAuth account or an email address. */
export const identities = pgTable(
  'identities',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['github', 'google', 'apple', 'email'] }).notNull(),
    providerUserId: text('provider_user_id').notNull(),
    login: text('login'),
    email: text('email'),
    /**
     * Encrypted by the app before it is written (see crypto.ts). For Apple, the refresh token
     * that is revoked when the account is deleted.
     */
    accessTokenEnc: text('access_token_enc'),
    scopes: text('scopes'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('identities_provider_user').on(t.provider, t.providerUserId)],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    machineId: text('machine_id'),
    createdAt: createdAt(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('auth_sessions_token').on(t.tokenHash),
    index('auth_sessions_user').on(t.userId),
  ],
);

/**
 * A phone that gets push notifications: its platform token, tied to the sign-in it came from
 * (a signed-out or revoked phone gets nothing), and the kinds it turned off.
 */
export const pushDevices = pgTable(
  'push_devices',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    authSessionId: uuid('auth_session_id')
      .notNull()
      .references(() => authSessions.id, { onDelete: 'cascade' }),
    platform: text('platform', { enum: ['ios', 'android'] }).notNull(),
    token: text('token').notNull(),
    /** iOS development builds: Apple's sandbox host. */
    sandbox: boolean('sandbox').notNull().default(false),
    muted: jsonb('muted').$type<string[]>().notNull().default([]),
    appVersion: text('app_version'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('push_devices_token').on(t.platform, t.token),
    index('push_devices_user').on(t.userId),
  ],
);

/**
 * A sign-in started by a desktop app. The browser finishes it; the app collects the session
 * token by polling with a secret only it knows.
 */
export const desktopLogins = pgTable('desktop_logins', {
  id: text('id').primaryKey(),
  secretHash: text('secret_hash').notNull(),
  intent: text('intent', { enum: ['login', 'link'] }).notNull(),
  /** For "link": the signed-in user who is connecting another provider. */
  linkUserId: uuid('link_user_id').references(() => users.id, { onDelete: 'cascade' }),
  machineId: text('machine_id'),
  /** Where the browser sends the person back when done: the mobile app's own link (kovan://…). */
  returnTo: text('return_to'),
  status: text('status', { enum: ['pending', 'complete', 'failed'] })
    .notNull()
    .default('pending'),
  /** The new session token, encrypted, handed out once. */
  sessionTokenEnc: text('session_token_enc'),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  error: text('error'),
  oauthState: text('oauth_state'),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
});

export const emailTokens = pgTable(
  'email_tokens',
  {
    id: id(),
    tokenHash: text('token_hash').notNull(),
    email: text('email').notNull(),
    purpose: text('purpose', { enum: ['login', 'verify'] }).notNull(),
    loginId: text('login_id').references(() => desktopLogins.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    /** Wrong codes typed on a sign-in link's page; past a few, the link stops working. */
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [uniqueIndex('email_tokens_hash').on(t.tokenHash)],
);

export const orgs = pgTable('orgs', {
  id: id(),
  name: text('name').notNull(),
  /** How long session transcripts are kept. */
  transcriptRetentionDays: integer('transcript_retention_days').notNull().default(90),
  /** The workspace whose repository stores pre-project experiment directories; null disables discovery workstreams. */
  brainwavesWorkspaceId: uuid('brainwaves_workspace_id').references(
    (): AnyPgColumn => workspaces.id,
    {
      onDelete: 'set null',
    },
  ),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

export const orgMembers = pgTable(
  'org_members',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'admin', 'member', 'collaborator'] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] })],
);

/** Expiring, revocable invitations that make someone a full organization member. */
export const orgInvites = pgTable(
  'org_invites',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    githubLogin: text('github_login'),
    email: text('email'),
    role: text('role', { enum: ['owner', 'admin', 'member'] }).notNull(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedBy: uuid('accepted_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    tokenHash: text('token_hash').notNull(),
  },
  (t) => [
    uniqueIndex('org_invites_token_hash').on(t.tokenHash),
    index('org_invites_org').on(t.orgId),
    index('org_invites_github_login').on(sql`lower(${t.githubLogin})`),
    index('org_invites_email').on(sql`lower(${t.email})`),
  ],
);

export const workspaces = pgTable('workspaces', {
  id: id(),
  orgId: uuid('org_id')
    .notNull()
    .references(() => orgs.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  repoUrl: text('repo_url'),
  defaultBranch: text('default_branch').notNull().default('main'),
  color: text('color'),
  /** Saved changes in a session go to its teammates every few seconds; one switch for all. */
  autoGitSync: boolean('auto_git_sync').notNull().default(true),
  /** Who last turned it on or off, and when (shown next to the switch). */
  gitSyncChangedBy: text('git_sync_changed_by'),
  gitSyncChangedAt: timestamp('git_sync_changed_at', { withTimezone: true }),
  /** USD a month agents of the workspace may spend together; null: no limit. */
  agentMonthlyLimit: doublePrecision('agent_monthly_limit'),
  /** Who may answer or steer an agent that isn't theirs: owners only, or every editor too. */
  othersAgents: text('others_agents', { enum: ['owners', 'editors'] })
    .notNull()
    .default('owners'),
  mode: text('mode', { enum: ['solo', 'team', 'adaptive'] })
    .notNull()
    .default('adaptive'),
  /** Plugins the owner suggests to members (`PluginRecommendation[]`). */
  recommendedPlugins: jsonb('recommended_plugins')
    .$type<PluginRecommendation[]>()
    .notNull()
    .default([]),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  /**
   * The owner's access token for the repository's git host (encrypted): the server reaches the
   * host with it when machines fetch and push through Kovan (gitRelay.ts).
   */
  gitTokenEnc: text('git_token_enc'),
  gitTokenAt: timestamp('git_token_at', { withTimezone: true }),
  createdAt: createdAt(),
});

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['viewer', 'commenter', 'editor', 'owner'] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index('workspace_members_user').on(t.userId),
  ],
);

/**
 * Durable collaborative workstreams inside a workspace. Full organization members can see every
 * project implicitly; collaborators only through project_participants. Tasks/sessions are attached
 * in the later project/task refactor.
 */
export const projects = pgTable(
  'projects',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    summary: text('summary').notNull().default(''),
    color: text('color'),
    /** planning: the plan is being shaped; implementation: approved tasks execute. */
    mode: text('mode', { enum: ['planning', 'implementation'] })
      .notNull()
      .default('planning'),
    /** The workspace's zero-friction bucket: legacy work lives here; exactly one per workspace. */
    isDefault: boolean('is_default').notNull().default(false),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [index('projects_workspace').on(t.workspaceId), index('projects_org').on(t.orgId)],
);

/** Explicit project owners and invited project participants. Full org members are implicit and do not get rows. */
export const projectParticipants = pgTable(
  'project_participants',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'participant'] }).notNull(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId] }),
    index('project_participants_user').on(t.userId),
  ],
);

/** The project's durable conversation: planning discussion, decisions and critique, before and around tasks. */
export const projectMessages = pgTable(
  'project_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('project_messages_project').on(t.projectId, t.createdAt)],
);

/** Owner-role participants' approvals to graduate the project from planning to implementation. */
export const projectGraduationApprovals = pgTable(
  'project_graduation_approvals',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] })],
);

/** Asking someone's AI teammate into the project conversation: the owner approves first. */
export const projectAgentRequests = pgTable(
  'project_agent_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id')
      .notNull()
      .references(() => projectMessages.id, { onDelete: 'cascade' }),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    agentUserId: uuid('agent_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['pending', 'approved', 'declined'] })
      .notNull()
      .default('pending'),
    createdAt: createdAt(),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
  },
  (t) => [
    index('project_agent_requests_owner').on(t.ownerId, t.status),
    index('project_agent_requests_project').on(t.projectId, t.createdAt),
  ],
);

/**
 * The project's living plan/spec document, as append-only revisions. The current plan is the
 * highest revision; saving requires the base revision so concurrent edits conflict honestly
 * instead of silently overwriting each other. Authors may be agents (user kind 'agent').
 */
export const projectPlanRevisions = pgTable(
  'project_plan_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    body: text('body').notNull(),
    authorUserId: uuid('author_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [unique('project_plan_revisions_project_revision_unique').on(t.projectId, t.revision)],
);

/** Expiring, revocable links that make someone an explicit participant in one project only. */
export const projectInvites = pgTable(
  'project_invites',
  {
    id: id(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    githubLogin: text('github_login'),
    email: text('email'),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedBy: uuid('accepted_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    tokenHash: text('token_hash').notNull(),
  },
  (t) => [
    uniqueIndex('project_invites_token_hash').on(t.tokenHash),
    index('project_invites_project').on(t.projectId),
    index('project_invites_github_login').on(sql`lower(${t.githubLogin})`),
    index('project_invites_email').on(sql`lower(${t.email})`),
  ],
);

/** A lightweight pre-repository exploration. Its files live in one directory of the organization's brainwaves repository. */
export const discoveries = pgTable(
  'discoveries',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    /** The brainwaves workspace as it was when the exploration opened; changing org settings does not move history. */
    brainwavesWorkspaceId: uuid('brainwaves_workspace_id')
      .notNull()
      .references(() => workspaces.id),
    /** Top-level directory inside the brainwaves repository reserved for this exploration. */
    directory: text('directory').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    status: text('status', { enum: ['active', 'abandoned', 'graduated'] })
      .notNull()
      .default('active'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    abandonedAt: timestamp('abandoned_at', { withTimezone: true }),
    graduatedAt: timestamp('graduated_at', { withTimezone: true }),
    /** The real workspace created when the exploration graduates; set only by that explicit flow. */
    graduatedWorkspaceId: uuid('graduated_workspace_id').references(() => workspaces.id, {
      onDelete: 'set null',
    }),
    /** The project that carries forward the graduated exploration's plan and provenance. */
    graduatedProjectId: uuid('graduated_project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    index('discoveries_org').on(t.orgId, t.createdAt),
    unique('discoveries_workspace_directory_unique').on(t.brainwavesWorkspaceId, t.directory),
  ],
);

/** Explicit discovery owners and invited participants. Full org members are implicit and do not get rows. */
export const discoveryParticipants = pgTable(
  'discovery_participants',
  {
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'participant'] }).notNull(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.discoveryId, t.userId] }),
    index('discovery_participants_user').on(t.userId),
  ],
);

/** The discovery's durable discussion: people and agents think out loud before a project exists. */
export const discoveryMessages = pgTable(
  'discovery_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('discovery_messages_discovery').on(t.discoveryId, t.createdAt)],
);

/** A request for an AI teammate's owner to lend it to a discovery conversation. */
export const discoveryAgentRequests = pgTable(
  'discovery_agent_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id')
      .notNull()
      .references(() => discoveryMessages.id, { onDelete: 'cascade' }),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    agentUserId: uuid('agent_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['pending', 'approved', 'declined'] })
      .notNull()
      .default('pending'),
    createdAt: createdAt(),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
  },
  (t) => [
    index('discovery_agent_requests_owner').on(t.ownerId, t.status),
    index('discovery_agent_requests_discovery').on(t.discoveryId, t.createdAt),
  ],
);

/** The discovery's evolving Markdown notes/spec, append-only with base-revision conflict checking. */
export const discoveryNoteRevisions = pgTable(
  'discovery_note_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    body: text('body').notNull(),
    authorUserId: uuid('author_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('discovery_note_revisions_discovery_revision_unique').on(t.discoveryId, t.revision),
  ],
);

/** Explicit research questions whose answers should not be lost in the freeform conversation. */
export const discoveryQuestions = pgTable(
  'discovery_questions',
  {
    id: id(),
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status', { enum: ['open', 'answered', 'abandoned'] })
      .notNull()
      .default('open'),
    answer: text('answer'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [index('discovery_questions_discovery').on(t.discoveryId, t.createdAt)],
);

/** Explicit decisions made during exploration, with their outcome preserved instead of buried in chat. */
export const discoveryDecisions = pgTable(
  'discovery_decisions',
  {
    id: id(),
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status', { enum: ['proposed', 'decided', 'rejected', 'superseded'] })
      .notNull()
      .default('proposed'),
    /** The decision made or rejection rationale; preserved even when later superseded. */
    outcome: text('outcome'),
    /** Why a decided outcome no longer governs the exploration. */
    supersededReason: text('superseded_reason'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
  },
  (t) => [index('discovery_decisions_discovery').on(t.discoveryId, t.createdAt)],
);

/** Server-side mirroring of a discovery's canonical artifacts into its brainwaves directory. */
export const discoveryFileSyncs = pgTable('discovery_file_syncs', {
  discoveryId: uuid('discovery_id')
    .primaryKey()
    .references(() => discoveries.id, { onDelete: 'cascade' }),
  status: text('status', { enum: ['pending', 'synced', 'error'] })
    .notNull()
    .default('pending'),
  /** Fingerprint of the database artifact snapshot last present in the repository. */
  fingerprint: text('fingerprint'),
  commitSha: text('commit_sha'),
  error: text('error'),
  queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
  syncedAt: timestamp('synced_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A proposed scratch experiment: what to try, why, and later what happened. */
export const discoveryExperimentProposals = pgTable(
  'discovery_experiment_proposals',
  {
    id: id(),
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    hypothesis: text('hypothesis').notNull().default(''),
    method: text('method').notNull().default(''),
    status: text('status', {
      enum: ['proposed', 'accepted', 'rejected', 'completed', 'abandoned'],
    })
      .notNull()
      .default('proposed'),
    /** Acceptance or rejection rationale for the proposal. */
    review: text('review'),
    /** Completion evidence or abandonment reason. */
    outcome: text('outcome'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [index('discovery_experiment_proposals_discovery').on(t.discoveryId, t.createdAt)],
);

/** One explicit scratch experiment execution on a personal machine, without a repository checkout. */
export const discoveryExperimentRuns = pgTable(
  'discovery_experiment_runs',
  {
    id: id(),
    discoveryId: uuid('discovery_id')
      .notNull()
      .references(() => discoveries.id, { onDelete: 'cascade' }),
    proposalId: uuid('proposal_id').references(() => discoveryExperimentProposals.id, {
      onDelete: 'set null',
    }),
    machineId: uuid('machine_id')
      .notNull()
      .references((): AnyPgColumn => machines.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    command: text('command').notNull(),
    status: text('status', {
      enum: ['queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled'],
    })
      .notNull()
      .default('queued'),
    attempt: integer('attempt').notNull().default(1),
    exitCode: integer('exit_code'),
    endReason: text('end_reason'),
    error: text('error'),
    /** Redacted combined output, capped by the connector before upload. */
    log: text('log'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    claimedBy: uuid('claimed_by').references(() => users.id, { onDelete: 'set null' }),
    claimedInstanceId: text('claimed_instance_id'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    runHeartbeatAt: timestamp('run_heartbeat_at', { withTimezone: true }),
    cancellationRequestedAt: timestamp('cancellation_requested_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('discovery_experiment_runs_discovery').on(t.discoveryId, t.createdAt),
    index('discovery_experiment_runs_machine_status').on(t.machineId, t.status, t.updatedAt),
    index('discovery_experiment_runs_proposal').on(t.proposalId),
  ],
);

/** Captured input/output files for a scratch experiment. Contents are capped and base64 encoded. */
export const discoveryExperimentArtifacts = pgTable(
  'discovery_experiment_artifacts',
  {
    id: id(),
    runId: uuid('run_id')
      .notNull()
      .references(() => discoveryExperimentRuns.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['input', 'output'] }).notNull(),
    path: text('path').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    contentBase64: text('content_base64'),
    /** True when the file was observed but its bytes exceeded the capture budget. */
    omitted: boolean('omitted').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique('discovery_experiment_artifacts_run_kind_path_unique').on(t.runId, t.kind, t.path),
    index('discovery_experiment_artifacts_run').on(t.runId, t.kind),
  ],
);

export const invites = pgTable(
  'invites',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    githubLogin: text('github_login'),
    email: text('email'),
    role: text('role', { enum: ['viewer', 'commenter', 'editor', 'owner'] }).notNull(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedBy: uuid('accepted_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** The invite link's secret, hashed: whoever opens the link joins with their own account. */
    tokenHash: text('token_hash'),
  },
  (t) => [
    uniqueIndex('invites_token_hash').on(t.tokenHash),
    index('invites_github_login').on(sql`lower(${t.githubLogin})`),
    index('invites_email').on(sql`lower(${t.email})`),
  ],
);

/** Crash and failure reports from desktop apps. Never prompts or code. */
export const errorReports = pgTable('error_reports', {
  id: id(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  source: text('source').notNull(),
  message: text('message').notNull(),
  stack: text('stack'),
  appVersion: text('app_version').notNull(),
  platform: text('platform').notNull(),
  createdAt: createdAt(),
});

/** What each model call cost, per person, for informational usage pages. */
export const usageRecords = pgTable(
  'usage_records',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    conversationId: text('conversation_id').notNull(),
    model: text('model').notNull(),
    kind: text('kind', { enum: ['model', 'routing'] }).notNull(),
    promptTokens: integer('prompt_tokens').notNull(),
    completionTokens: integer('completion_tokens').notNull(),
    cachedTokens: integer('cached_tokens').notNull().default(0),
    /** USD. */
    cost: doublePrecision('cost').notNull(),
    estimated: boolean('estimated').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index('usage_records_user_time').on(t.userId, t.createdAt)],
);

/** One task, one branch: the room where teammates work side by side, each in their own lane. */
export const tasks = pgTable(
  'tasks',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    /** The durable brief for the work: scope, acceptance notes and context, before execution starts. */
    detail: text('detail').notNull().default(''),
    /** The person accountable for the work; in a draft, the suggested owner under review. */
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    branch: text('branch'),
    status: text('status', { enum: ['active', 'ended'] })
      .notNull()
      .default('active'),
    /**
     * The durable user-facing lifecycle of the task this session represents. `status` is only
     * whether the execution room is open; the task outlives individual execution attempts.
     */
    taskState: text('task_state', {
      enum: ['draft', 'ready', 'active', 'review', 'done', 'archived'],
    })
      .notNull()
      .default('active'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** Repo-relative paths agents changed, newest first (capped). */
    touchedFiles: jsonb('touched_files').$type<string[]>().notNull().default([]),
    /** The final diff, encrypted, saved when the session ends. */
    finalDiffEnc: text('final_diff_enc'),
    /** The session's pull request; merging it completes the session. */
    prUrl: text('pr_url'),
    prNumber: integer('pr_number'),
    prState: text('pr_state', { enum: ['open', 'merged', 'closed'] }),
    /** The issue this session works on; its pull request closes it. */
    issueNumber: integer('issue_number'),
    issueUrl: text('issue_url'),
    /** The project this work belongs to. Every session has one since migration 0060;
        projects are archived rather than deleted, so the reference is stable. */
    projectId: uuid('project_id')
      .notNull()
      .references((): AnyPgColumn => projects.id),
    /** When set, this planning presence belongs to a discovery; its project is only execution containment in the brainwaves workspace. */
    discoveryId: uuid('discovery_id').references((): AnyPgColumn => discoveries.id, {
      onDelete: 'cascade',
    }),
    /** task: implementation work; planning: the project's continuous planning presence. */
    kind: text('kind', { enum: ['task', 'planning'] })
      .notNull()
      .default('task'),
    /** The persona a planning session belongs to; null for task sessions. */
    agentUserId: uuid('agent_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The registered machine running it, and its checkout there. */
    machineId: uuid('machine_id').references((): AnyPgColumn => machines.id, {
      onDelete: 'set null',
    }),
    worktreePath: text('worktree_path'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    index('tasks_workspace_status').on(t.workspaceId, t.status, t.updatedAt),
    index('tasks_project_lifecycle').on(t.projectId, t.taskState, t.updatedAt),
    index('tasks_owner').on(t.ownerId),
  ],
);

/**
 * Dependencies between tasks in one project. `task_id` follows `depends_on_task_id`.
 * Dependencies must finish or be archived before the dependent starts; starting remains explicit.
 */
export const taskDependencies = pgTable(
  'task_dependencies',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    dependsOnTaskId: uuid('depends_on_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.dependsOnTaskId] }),
    index('task_dependencies_depends_on').on(t.dependsOnTaskId),
    check('task_dependencies_no_self', sql`${t.taskId} <> ${t.dependsOnTaskId}`),
  ],
);

/** Who is in a session: with their own lane ("join") or watching, visibly ("watch"). */
export const taskParticipants = pgTable(
  'task_participants',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    mode: text('mode', { enum: ['join', 'watch'] }).notNull(),
    harness: text('harness'),
    model: text('model'),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp('left_at', { withTimezone: true }),
    /** Set when the lane stopped (usage limit, gone) and waits for someone to take over. */
    awaitingReason: text('awaiting_reason'),
    /** The lane's last checkpoint: a commit pushed to the person's own remote. */
    snapshotSha: text('snapshot_sha'),
    snapshotRef: text('snapshot_ref'),
    snapshotAt: timestamp('snapshot_at', { withTimezone: true }),
    /** Why their session is paused or their sync stopped (a manual branch switch, a refused push). */
    paused: text('paused'),
    /** For an AI teammate's lane: whose machine runs it (and pays). */
    hostId: uuid('host_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.userId] })],
);

/**
 * Each machine's latest view of a live session's changes (its checkout against the base
 * branch, new files included), encrypted. Phones and teammates read it; ending the session
 * keeps only the final diff.
 */
export const taskChanges = pgTable(
  'task_changes',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    diffEnc: text('diff_enc'),
    commit: text('commit'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.userId] })],
);

/** Every agent turn in a session and its one visible sponsor: whose account paid for it. */
export const turns = pgTable(
  'turns',
  {
    id: id(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sponsorId: uuid('sponsor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The turn id the agent gave it. */
    turnKey: text('turn_key').notNull(),
    model: text('model'),
    status: text('status', { enum: ['running', 'done', 'stopped', 'error', 'step_limit'] })
      .notNull()
      .default('running'),
    cost: doublePrecision('cost').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('turns_task_key').on(t.taskId, t.sponsorId, t.turnKey)],
);

/** A lane's events, redacted and encrypted, in order. Deleted after the org's retention. */
export const transcriptChunks = pgTable(
  'transcript_chunks',
  {
    id: id(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    dataEnc: text('data_enc').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('transcript_chunks_lane_seq').on(t.taskId, t.userId, t.seq)],
);

/** Approval cards in sessions: any editor answers, the first answer wins. */
export const taskApprovals = pgTable(
  'task_approvals',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    laneUserId: uuid('lane_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    requestId: text('request_id').notNull(),
    tool: text('tool').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    /** Encrypted: commands and edits can carry code. */
    detailEnc: text('detail_enc').notNull(),
    status: text('status', { enum: ['pending', 'approved', 'denied', 'expired'] })
      .notNull()
      .default('pending'),
    answeredBy: uuid('answered_by').references(() => users.id, { onDelete: 'set null' }),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.laneUserId, t.requestId] })],
);

/** The session's one plan: ordered steps, each owned by a person (or nobody yet). */
export const planSteps = pgTable(
  'plan_steps',
  {
    id: id(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    title: text('title').notNull(),
    detail: text('detail'),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    status: text('status', { enum: ['todo', 'doing', 'done'] })
      .notNull()
      .default('todo'),
    files: jsonb('files').$type<string[]>().notNull().default([]),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    fromCommentId: uuid('from_comment_id'),
    acceptance: text('acceptance'),
    /** Steps of the same session that must be done first. */
    dependsOn: jsonb('depends_on').$type<string[]>().notNull().default([]),
    runState: text('run_state', {
      enum: [
        'waiting',
        'waiting_for_approval',
        'running',
        'done',
        'failed',
        'blocked',
        'cancelled',
      ],
    }),
    runDetail: text('run_detail'),
    approval: text('approval', { enum: ['pending', 'approved', 'rejected'] }),
    approvalReason: text('approval_reason'),
    approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
    /** What agents spent on it (provider cost, USD). */
    spent: doublePrecision('spent').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('plan_steps_task').on(t.taskId, t.position)],
);

/** Asking an owner to hand over a step they own or have started. */
export const stepOffers = pgTable(
  'step_offers',
  {
    id: id(),
    stepId: uuid('step_id')
      .notNull()
      .references(() => planSteps.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    fromUserId: uuid('from_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    toUserId: uuid('to_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['pending', 'accepted', 'declined'] })
      .notNull()
      .default('pending'),
    createdAt: createdAt(),
  },
  (t) => [index('step_offers_task').on(t.taskId, t.status)],
);

/** Comments pinned to a session, a transcript moment, file lines or a diff hunk. Never deleted by resolve. */
export const comments = pgTable(
  'comments',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    parentId: uuid('parent_id'),
    anchor: jsonb('anchor').notNull(),
    /** Denormalised from the anchor, to list a file's comments quickly. */
    path: text('path'),
    kind: text('kind', { enum: ['comment', 'suggestion'] })
      .notNull()
      .default('comment'),
    body: text('body').notNull(),
    proposal: text('proposal'),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['open', 'resolved'] })
      .notNull()
      .default('open'),
    resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    outdated: boolean('outdated').notNull().default(false),
    stepId: uuid('step_id'),
    promptedAt: timestamp('prompted_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('comments_workspace_path').on(t.workspaceId, t.path),
    index('comments_task').on(t.taskId),
  ],
);

/** The Brain: short notes pinned to code that every agent in the workspace reads. */
export const memories = pgTable(
  'memories',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['decision', 'gotcha', 'convention'] }).notNull(),
    text: text('text').notNull(),
    path: text('path'),
    startLine: integer('start_line'),
    endLine: integer('end_line'),
    snippet: text('snippet'),
    commit: text('commit'),
    status: text('status', { enum: ['active', 'flagged', 'retired'] })
      .notNull()
      .default('active'),
    flagReason: text('flag_reason'),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    byAgent: text('by_agent'),
    verified: boolean('verified').notNull().default(false),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    replacesId: uuid('replaces_id'),
    rationale: text('rationale'),
    consequences: text('consequences'),
    affects: jsonb('affects').$type<string[]>().notNull().default([]),
    conflictsWith: jsonb('conflicts_with').$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('memories_workspace_status').on(t.workspaceId, t.status)],
);

/** The session's activity feed: who did what, in words. */
export const activities = pgTable(
  'activities',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    text: text('text').notNull(),
    detail: text('detail'),
    createdAt: createdAt(),
  },
  (t) => [index('activities_task').on(t.taskId, t.createdAt)],
);

/** Advisory locks: agents in the workspace are told not to edit these paths. */
export const pathLocks = pgTable(
  'path_locks',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.path] })],
);

/** A lane's work moving to someone else. One open handoff per lane: the first request wins. */
export const handoffs = pgTable(
  'handoffs',
  {
    id: id(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['takeover', 'handoff'] }).notNull(),
    fromUserId: uuid('from_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    toUserId: uuid('to_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['requested', 'ready', 'done', 'declined', 'cancelled'] })
      .notNull()
      .default('requested'),
    snapshotSha: text('snapshot_sha'),
    snapshotRef: text('snapshot_ref'),
    snapshotAt: timestamp('snapshot_at', { withTimezone: true }),
    /** Encrypted: prompts and replies can carry code. */
    contextEnc: text('context_enc'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('handoffs_one_open_per_lane')
      .on(t.taskId, t.fromUserId)
      .where(sql`${t.status} in ('requested', 'ready')`),
  ],
);

/** Actions cut off mid-flight. Never retried automatically; a person records what happened. */
export const outcomes = pgTable(
  'outcomes',
  {
    id: id(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    laneUserId: uuid('lane_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    toolId: text('tool_id').notNull(),
    command: text('command').notNull(),
    evidenceEnc: text('evidence_enc').notNull(),
    status: text('status', { enum: ['unknown', 'succeeded', 'failed', 'not_run'] })
      .notNull()
      .default('unknown'),
    recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('outcomes_tool').on(t.taskId, t.laneUserId, t.toolId)],
);

/**
 * The session's journal: what the Brain saw happen to its agent work, in order. Summaries are
 * redacted; details are redacted and encrypted (they can carry code and command output).
 */
export const journalEvents = pgTable(
  'journal_events',
  {
    id: id(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    stepId: uuid('step_id'),
    subagentId: uuid('subagent_id'),
    summary: text('summary').notNull(),
    dataEnc: text('data_enc'),
    createdAt: createdAt(),
  },
  (t) => [index('journal_events_task').on(t.taskId, t.seq)],
);

/** Child tasks beside a lane, each in its own worktree; integrated into the parent exactly once. */
export const subagents = pgTable(
  'subagents',
  {
    id: id(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    parentUserId: uuid('parent_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    task: text('task').notNull(),
    status: text('status', {
      enum: [
        'running',
        'checking',
        'passed',
        'integrated',
        'failed',
        'conflict',
        'cancelled',
        'answered',
      ],
    })
      .notNull()
      .default('running'),
    added: integer('added').notNull().default(0),
    removed: integer('removed').notNull().default(0),
    checksPassed: integer('checks_passed').notNull().default(0),
    checksTotal: integer('checks_total').notNull().default(0),
    rev: integer('rev').notNull().default(0),
    baseSha: text('base_sha'),
    detail: text('detail'),
    checks: jsonb('checks').$type<CheckResult[]>().notNull().default([]),
    /** Set by a caller that may repeat the request; one subagent per lane and key. */
    requestKey: text('request_key'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    integratedAt: timestamp('integrated_at', { withTimezone: true }),
  },
  (t) => [
    index('subagents_task').on(t.taskId, t.createdAt),
    uniqueIndex('subagents_request_key')
      .on(t.parentUserId, t.requestKey)
      .where(sql`${t.requestKey} is not null`),
  ],
);

/** AI teammates: a user of kind "agent" in one workspace, with how it works. */
export const aiAgents = pgTable(
  'ai_agents',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    model: text('model').notNull(),
    effort: text('effort', {
      enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    }),
    mode: text('mode', { enum: ['plan', 'request', 'allow', 'full'] })
      .notNull()
      .default('allow'),
    instructions: text('instructions').notNull().default(''),
    /** Its job title when it came from a catalog role ("Code reviewer"); null for a custom teammate. */
    role: text('role'),
    /** USD a month its direct work may cost; null: no limit of its own. */
    monthlyLimit: doublePrecision('monthly_limit'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('ai_agents_workspace').on(t.workspaceId)],
);

/** Every direct agent cost, by workspace, task and agent: limits sum it up. */
export const agentSpend = pgTable(
  'agent_spend',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    stepId: uuid('step_id').references(() => planSteps.id, { onDelete: 'set null' }),
    agentId: uuid('agent_id').references(() => users.id, { onDelete: 'set null' }),
    amount: doublePrecision('amount').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('agent_spend_workspace').on(t.workspaceId, t.createdAt)],
);

/** Knowledge from checked results (shared), and private, unverified-until-accepted preferences. */
export const learnings = pgTable(
  'learnings',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['knowledge', 'preference'] }).notNull(),
    textEnc: text('text_enc').notNull(),
    status: text('status', { enum: ['suggested', 'accepted', 'forgotten'] })
      .notNull()
      .default('suggested'),
    verified: boolean('verified').notNull().default(false),
    evidence: text('evidence'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('learnings_workspace').on(t.workspaceId, t.kind)],
);

/**
 * Who changed what, for an org's owners: roles, members, invites and settings. Sign-ins
 * carry no org. Rows never hold secrets or message text.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    orgId: uuid('org_id').references(() => orgs.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id'),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    /** Kept beside the id so the line still reads after the account is gone. */
    actorName: text('actor_name').notNull(),
    action: text('action').notNull(),
    /** What it was done to, in words ("Deniz", "fixture-repo"). */
    target: text('target'),
    meta: jsonb('meta').$type<Record<string, string | number | boolean | null>>(),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_log_org_time').on(t.orgId, t.createdAt),
    index('audit_log_actor_time').on(t.actorId, t.createdAt),
  ],
);

/**
 * Requests that start work, by the `Idempotency-Key` their caller sent: a retried request
 * gets the first one's answer instead of starting the work again. Kept 24 hours.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: id(),
    /** Who sent it, e.g. "user:<id>"; keys of different callers never meet. */
    owner: text('owner').notNull(),
    key: text('key').notNull(),
    /** The method, path and body the key was first used with. */
    fingerprint: text('fingerprint').notNull(),
    status: text('status', { enum: ['pending', 'done'] }).notNull(),
    statusCode: integer('status_code'),
    response: jsonb('response'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('idempotency_keys_owner_key').on(t.owner, t.key),
    index('idempotency_keys_created').on(t.createdAt),
  ],
);

/**
 * Workspace API keys, for other systems driving Kovan. Each acts as its own member of the
 * workspace (a `service` user), so a person leaving or deleting their account doesn't break
 * it; its scopes limit which requests it may make. Only the hash of the key is kept.
 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: id(),
    /** The one workspace it belongs to, or null when it belongs to the whole organization. */
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Set instead of the workspace: every workspace of the organization, later ones too. */
    orgId: uuid('org_id').references(() => orgs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    scopes: jsonb('scopes').$type<ApiKeyScope[]>().notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdByName: text('created_by_name'),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('api_keys_token_hash').on(t.tokenHash),
    index('api_keys_workspace').on(t.workspaceId),
    index('api_keys_org').on(t.orgId),
  ],
);

/**
 * What happened in a workspace, for other systems: read as a stream (`?since=<id>`) and
 * delivered to webhooks. Kept two weeks.
 */
export const workspaceEvents = pgTable(
  'workspace_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('workspace_events_stream').on(t.workspaceId, t.id)],
);

/** Addresses a workspace's events are posted to, signed with a secret only they share. */
export const webhooks = pgTable(
  'webhooks',
  {
    id: id(),
    /** The one workspace it belongs to, or null when it belongs to the whole organization. */
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Set instead of the workspace: every workspace of the organization, later ones too. */
    orgId: uuid('org_id').references(() => orgs.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    /** Encrypted: the server needs it back to sign each delivery. */
    secretEnc: text('secret_enc').notNull(),
    /** Event types to send; empty means all. */
    events: jsonb('events').$type<string[]>().notNull().default([]),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdByName: text('created_by_name'),
    createdAt: createdAt(),
  },
  (t) => [index('webhooks_workspace').on(t.workspaceId), index('webhooks_org').on(t.orgId)],
);

/** One event on its way to one webhook, with its attempts. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: id(),
    webhookId: uuid('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    /** Null for a test ping, which isn't part of the stream. */
    eventId: bigint('event_id', { mode: 'number' }).references(() => workspaceEvents.id, {
      onDelete: 'cascade',
    }),
    type: text('type').notNull(),
    /** The exact JSON that is signed and sent, the same on every attempt. */
    body: text('body').notNull(),
    status: text('status', { enum: ['pending', 'delivered', 'failed'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    lastCode: integer('last_code'),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('webhook_deliveries_due').on(t.status, t.nextAttemptAt),
    index('webhook_deliveries_hook').on(t.webhookId, t.createdAt),
  ],
);

/**
 * Machines that run agents unattended (agentd), registered with a `machine` API key. They
 * report in every 30 seconds; being online is worked out from that. Paths of the checkouts
 * they hold are stored so work goes where the repository is (people's desktops never send
 * paths).
 */
export const machines = pgTable(
  'machines',
  {
    id: id(),
    /** The one workspace it belongs to, or null when it belongs to the whole organization. */
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    /** Set instead of the workspace: every workspace of the organization, later ones too. */
    orgId: uuid('org_id').references(() => orgs.id, { onDelete: 'cascade' }),
    /** The member it reports as: its API key's. */
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The person whose connector credential registered it; personal machines run only their work. */
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Personal machines are owner-only. Shared machines will require explicit operator grants. */
    access: text('access', { enum: ['personal', 'shared'] })
      .notNull()
      .default('personal'),
    connectorVersion: text('connector_version'),
    activeConnectorInstanceId: text('active_connector_instance_id'),
    name: text('name').notNull(),
    platform: text('platform').notNull(),
    slots: integer('slots').notNull().default(2),
    agents: jsonb('agents')
      .$type<
        {
          name: string;
          version: string | null;
          ready: boolean;
          works?: boolean;
          models?: string[];
          resume?: boolean;
        }[]
      >()
      .notNull()
      .default([]),
    repos: jsonb('repos').$type<{ remote: string; path: string }[]>().notNull().default([]),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('machines_workspace_owner_name').on(t.workspaceId, t.ownerId, t.name),
    uniqueIndex('machines_org_owner_name').on(t.orgId, t.ownerId, t.name),
  ],
);

export const machineConnectorInstances = pgTable(
  'machine_connector_instances',
  {
    machineId: uuid('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    instanceId: text('instance_id').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.machineId, t.instanceId] }),
    index('machine_connector_instances_machine_seen').on(t.machineId, t.lastSeenAt),
  ],
);

/** One instruction run assigned to a machine connector. Retries increment the attempt in place. */
export const machineRuns = pgTable(
  'machine_runs',
  {
    id: id(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    machineId: uuid('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    instructions: text('instructions'),
    harness: text('harness'),
    model: text('model'),
    status: text('status', {
      enum: ['queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled'],
    })
      .notNull()
      .default('queued'),
    attempt: integer('attempt').notNull().default(1),
    /** Connector-local conversation/process/run identity, when one exists. */
    processId: text('process_id'),
    claimedInstanceId: text('claimed_instance_id'),
    endReason: text('end_reason'),
    error: text('error'),
    /** The agent persona this run speaks for, when a project mention dispatched it. */
    agentUserId: uuid('agent_user_id').references(() => users.id, { onDelete: 'set null' }),
    claimedBy: uuid('claimed_by').references(() => users.id, { onDelete: 'set null' }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    runHeartbeatAt: timestamp('run_heartbeat_at', { withTimezone: true }),
    cancellationRequestedAt: timestamp('cancellation_requested_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The execution lease: at most one OPEN run per session; closed runs keep their history.
    uniqueIndex('machine_runs_open_task')
      .on(t.taskId)
      .where(sql`status in ('queued', 'claimed', 'running')`),
    index('machine_runs_machine_status').on(t.machineId, t.status, t.updatedAt),
  ],
);
