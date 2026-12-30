import { z } from 'zod';

/** How the caller can see an experiment: as its owner, an explicitly invited participant, or through full organization membership. */
export const ExperimentAccessSchema = z.enum(['owner', 'participant', 'organization']);
export type ExperimentAccess = z.infer<typeof ExperimentAccessSchema>;

export const ExperimentStatusSchema = z.enum(['active', 'archived']);
export type ExperimentStatus = z.infer<typeof ExperimentStatusSchema>;

/**
 * A free-form pre-project experiment. Kovan owns identity, access and conversation;
 * the directory in the experiments repository belongs to the people and agents working in it.
 */
export const ExperimentSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  /** The workspace whose repository held this experiment's directory when it opened. */
  experimentsWorkspaceId: z.string(),
  /** Top-level directory reserved for this experiment inside the experiments repository. */
  directory: z.string(),
  title: z.string(),
  summary: z.string(),
  status: ExperimentStatusSchema,
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  access: ExperimentAccessSchema,
  /** Experiment owners and organization owner/admins may change metadata, lifecycle and participants. */
  canManage: z.boolean(),
});
export type Experiment = z.infer<typeof ExperimentSchema>;

export const CreateExperimentSchema = z.object({
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().max(4000).default(''),
});
export type CreateExperiment = z.infer<typeof CreateExperimentSchema>;

export const UpdateExperimentSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().max(4000),
  })
  .partial();
export type UpdateExperiment = z.infer<typeof UpdateExperimentSchema>;

export const ExperimentParticipantSchema = z.object({
  experimentId: z.string(),
  userId: z.string(),
  name: z.string(),
  githubLogin: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  email: z.string().nullable(),
  /** Owners manage the experiment; participants are explicitly invited collaborators. */
  role: z.enum(['owner', 'participant']),
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
});
export type ExperimentParticipant = z.infer<typeof ExperimentParticipantSchema>;

export const ExperimentMessageSchema = z.object({
  id: z.string(),
  experimentId: z.string(),
  userId: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
});
export type ExperimentMessage = z.infer<typeof ExperimentMessageSchema>;

export const PostExperimentMessageSchema = z.object({
  body: z.string().trim().min(1).max(10_000),
});

/** Asking someone's AI teammate into the experiment conversation, pending their approval. */
export interface ExperimentAgentRequest {
  id: string;
  experimentId: string;
  status: 'pending' | 'approved' | 'declined';
  agentName: string;
  requesterName: string;
  /** The caller owns the teammate and must answer this one. */
  mine: boolean;
  createdAt: string;
}

/** Active experiment execution currently lent on one of this person's machines. */
export interface ExperimentAgentExecutionInboxItem {
  experimentId: string;
  experimentTitle: string;
  orgId: string;
  agentUserId: string;
  agentName: string;
  machineName: string;
  state: 'queued' | 'claimed' | 'running';
  updatedAt: string;
}

/** A pending request in the owner's inbox, with only the mentioning message as approval context. */
export interface ExperimentAgentRequestInboxItem extends ExperimentAgentRequest {
  orgId: string;
  experimentTitle: string;
  mentionText: string;
}

/** Safe execution metadata for one continuous experiment agent presence. Never includes instructions or execution-room content. */
export interface ExperimentExecutionAgentStatus {
  agentUserId: string;
  agentName: string;
  state: 'idle' | 'queued' | 'claimed' | 'running';
  queuedMentions: number;
  machineName: string | null;
  lastRunStatus: 'queued' | 'claimed' | 'running' | 'succeeded' | 'failed' | 'cancelled' | null;
  lastError: string | null;
  updatedAt: string | null;
  publication: {
    state: 'unknown' | 'published' | 'failed';
    error: string | null;
    at: string | null;
  };
}

/** Experiment-scoped execution visibility: metadata only, not access to the contained execution task. */
export interface ExperimentExecutionStatus {
  state: 'idle' | 'queued' | 'running';
  agents: ExperimentExecutionAgentStatus[];
}

/** Repository inspection links for the free-form experiment branch. Null when the host has no known web compare/tree format. */
export interface ExperimentRepositoryView {
  repoUrl: string;
  defaultBranch: string;
  branch: string;
  branchUrl: string | null;
  compareUrl: string | null;
}

/** Best-effort hosted-repository links. Currently GitHub's tree/compare format is the only one Kovan understands. */
export function experimentRepositoryView(
  repoUrl: string,
  defaultBranch: string,
  directory: string,
): ExperimentRepositoryView {
  const branch = `experiment/${directory}`;
  const github = repoUrl.startsWith('github.com/') ? `https://${repoUrl}` : null;
  return {
    repoUrl,
    defaultBranch,
    branch,
    branchUrl: github ? `${github}/tree/${branch}` : null,
    compareUrl: github ? `${github}/compare/${defaultBranch}...${branch}` : null,
  };
}
