import { z } from 'zod';

/** How the caller can see a discovery: as its owner, an explicitly invited participant, or through full organization membership. */
export const DiscoveryAccessSchema = z.enum(['owner', 'participant', 'organization']);
export type DiscoveryAccess = z.infer<typeof DiscoveryAccessSchema>;

export const DiscoveryStatusSchema = z.enum(['active', 'abandoned', 'graduated']);
export type DiscoveryStatus = z.infer<typeof DiscoveryStatusSchema>;

export const DiscoverySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  /** The workspace whose repository holds this exploration's directory when it was opened. */
  brainwavesWorkspaceId: z.string(),
  /** Top-level directory reserved for this exploration inside the brainwaves repository. */
  directory: z.string(),
  title: z.string(),
  summary: z.string(),
  status: DiscoveryStatusSchema,
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  abandonedAt: z.string().nullable(),
  graduatedAt: z.string().nullable(),
  graduatedWorkspaceId: z.string().nullable(),
  graduatedProjectId: z.string().nullable(),
  access: DiscoveryAccessSchema,
  /** Discovery owners and organization owner/admins may change metadata, lifecycle and participants. */
  canManage: z.boolean(),
});
export type Discovery = z.infer<typeof DiscoverySchema>;

/** Server-side mirror state for the discovery's managed files in the brainwaves repository. */
export const DiscoveryFileSyncSchema = z.object({
  discoveryId: z.string(),
  status: z.enum(['pending', 'synced', 'error']),
  /** Fingerprint of the database artifact snapshot last present in the repository. */
  fingerprint: z.string().nullable(),
  commitSha: z.string().nullable(),
  error: z.string().nullable(),
  queuedAt: z.string(),
  syncedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type DiscoveryFileSync = z.infer<typeof DiscoveryFileSyncSchema>;

export const CreateDiscoverySchema = z.object({
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().max(4000).default(''),
});
export type CreateDiscovery = z.infer<typeof CreateDiscoverySchema>;

export const UpdateDiscoverySchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().max(4000),
  })
  .partial();
export type UpdateDiscovery = z.infer<typeof UpdateDiscoverySchema>;

export const GraduateDiscoverySchema = z
  .object({
    workspaceId: z.string().uuid().optional(),
    projectId: z.string().uuid().optional(),
    newWorkspace: z
      .object({
        name: z.string().trim().min(1).max(80),
        repoUrl: z.string().max(300).nullable().default(null),
        defaultBranch: z.string().trim().min(1).max(200).default('main'),
      })
      .optional(),
  })
  .refine(
    (value) =>
      [Boolean(value.workspaceId), Boolean(value.projectId), Boolean(value.newWorkspace)].filter(
        Boolean,
      ).length === 1,
    { message: 'Choose exactly one workspace, project, or new workspace for graduation' },
  );
export type GraduateDiscovery = z.infer<typeof GraduateDiscoverySchema>;

export const DiscoveryParticipantSchema = z.object({
  discoveryId: z.string(),
  userId: z.string(),
  name: z.string(),
  githubLogin: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  email: z.string().nullable(),
  /** Owners manage the discovery; participants are explicitly invited collaborators. */
  role: z.enum(['owner', 'participant']),
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
});
export type DiscoveryParticipant = z.infer<typeof DiscoveryParticipantSchema>;

export const DiscoveryMessageSchema = z.object({
  id: z.string(),
  discoveryId: z.string(),
  userId: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
});
export type DiscoveryMessage = z.infer<typeof DiscoveryMessageSchema>;

export const PostDiscoveryMessageSchema = z.object({
  body: z.string().trim().min(1).max(10_000),
});

/** Asking someone's AI teammate into the discovery conversation, pending their approval. */
export interface DiscoveryAgentRequest {
  id: string;
  discoveryId: string;
  status: 'pending' | 'approved' | 'declined';
  agentName: string;
  requesterName: string;
  /** The caller owns the teammate and must answer this one. */
  mine: boolean;
  createdAt: string;
}

export const DiscoveryNoteSchema = z.object({
  discoveryId: z.string(),
  /** The current revision number; 0 means no note has ever been saved. */
  revision: z.number().int().min(0),
  body: z.string(),
  authorUserId: z.string().nullable(),
  authorName: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type DiscoveryNote = z.infer<typeof DiscoveryNoteSchema>;

export const SaveDiscoveryNoteSchema = z.object({
  /** The revision this save is based on; saving against a stale base conflicts honestly. */
  baseRevision: z.number().int().min(0),
  body: z.string().max(200_000),
});

export const DiscoveryQuestionSchema = z.object({
  id: z.string(),
  discoveryId: z.string(),
  title: z.string(),
  body: z.string(),
  status: z.enum(['open', 'answered', 'abandoned']),
  answer: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type DiscoveryQuestion = z.infer<typeof DiscoveryQuestionSchema>;

export const CreateDiscoveryQuestionSchema = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().max(8000).default(''),
});

export const UpdateDiscoveryQuestionSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    body: z.string().trim().max(8000),
  })
  .partial();

export const AnswerDiscoveryQuestionSchema = z.object({
  answer: z.string().trim().min(1).max(8000),
});

export const DiscoveryDecisionSchema = z.object({
  id: z.string(),
  discoveryId: z.string(),
  title: z.string(),
  body: z.string(),
  status: z.enum(['proposed', 'decided', 'rejected', 'superseded']),
  outcome: z.string().nullable(),
  supersededReason: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resolvedAt: z.string().nullable(),
  supersededAt: z.string().nullable(),
});
export type DiscoveryDecision = z.infer<typeof DiscoveryDecisionSchema>;

export const CreateDiscoveryDecisionSchema = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().max(8000).default(''),
});
export const UpdateDiscoveryDecisionSchema = CreateDiscoveryDecisionSchema.partial();
export const ResolveDiscoveryDecisionSchema = z.object({
  resolution: z.string().trim().min(1).max(8000),
});

export const DiscoveryExperimentProposalSchema = z.object({
  id: z.string(),
  discoveryId: z.string(),
  title: z.string(),
  hypothesis: z.string(),
  method: z.string(),
  status: z.enum(['proposed', 'accepted', 'rejected', 'completed', 'abandoned']),
  review: z.string().nullable(),
  outcome: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  reviewedAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
});
export type DiscoveryExperimentProposal = z.infer<typeof DiscoveryExperimentProposalSchema>;

export const CreateDiscoveryExperimentProposalSchema = z.object({
  title: z.string().trim().min(1).max(160),
  hypothesis: z.string().trim().max(8000).default(''),
  method: z.string().trim().max(8000).default(''),
});
export const UpdateDiscoveryExperimentProposalSchema =
  CreateDiscoveryExperimentProposalSchema.partial();
export const ResolveDiscoveryExperimentProposalSchema = z.object({
  resolution: z.string().trim().min(1).max(8000),
});

/** A safe POSIX-style relative path inside an experiment scratch directory. */
export function isSafeExperimentPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 240 &&
    !path.startsWith('/') &&
    !/^[a-zA-Z]:/.test(path) &&
    !path.includes('\\') &&
    path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
  );
}

export const ExperimentPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(isSafeExperimentPath, 'Use a relative path inside the experiment directory');

export const DiscoveryExperimentInputFileSchema = z.object({
  path: ExperimentPathSchema,
  /** Text input content. It is stored and delivered to the machine as bytes exactly as UTF-8. */
  content: z.string().max(100_000),
});
export type DiscoveryExperimentInputFile = z.infer<typeof DiscoveryExperimentInputFileSchema>;

export const DiscoveryExperimentRunStatusSchema = z.enum([
  'queued',
  'claimed',
  'running',
  'succeeded',
  'failed',
  'cancelled',
]);
export type DiscoveryExperimentRunStatus = z.infer<typeof DiscoveryExperimentRunStatusSchema>;

export const DiscoveryExperimentArtifactSchema = z.object({
  id: z.string(),
  runId: z.string(),
  kind: z.enum(['input', 'output']),
  path: z.string(),
  sizeBytes: z.number().int().min(0),
  sha256: z.string(),
  /** Capped artifact bytes as base64; null when the connector honestly omitted an oversize file. */
  contentBase64: z.string().nullable(),
  omitted: z.boolean(),
  createdAt: z.string(),
});
export type DiscoveryExperimentArtifact = z.infer<typeof DiscoveryExperimentArtifactSchema>;

export const DiscoveryExperimentRunSchema = z.object({
  id: z.string(),
  discoveryId: z.string(),
  proposalId: z.string().nullable(),
  machineId: z.string(),
  title: z.string(),
  command: z.string(),
  status: DiscoveryExperimentRunStatusSchema,
  attempt: z.number().int(),
  exitCode: z.number().int().nullable(),
  endReason: z.string().nullable(),
  error: z.string().nullable(),
  /** Whether the connector's active-run lease is still fresh. */
  active: z.boolean(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  claimedAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  runHeartbeatAt: z.string().nullable(),
  cancellationRequestedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export type DiscoveryExperimentRun = z.infer<typeof DiscoveryExperimentRunSchema>;

export const CreateDiscoveryExperimentRunSchema = z.object({
  proposalId: z.string().uuid().nullable().default(null),
  title: z.string().trim().max(160).default(''),
  /** The exact shell command the person chooses to run on their own explicit machine. */
  command: z.string().trim().min(1).max(20_000),
  machine: z.string().trim().min(1).max(100).default('auto'),
  inputFiles: z.array(DiscoveryExperimentInputFileSchema).max(20).default([]),
});
export type CreateDiscoveryExperimentRun = z.infer<typeof CreateDiscoveryExperimentRunSchema>;

/** What a connector needs to execute an experiment: the run plus its canonical input bytes. */
export interface DiscoveryExperimentAssignment {
  run: DiscoveryExperimentRun;
  inputFiles: { path: string; contentBase64: string }[];
}

export const DiscoveryExperimentCompleteArtifactSchema = z.object({
  path: ExperimentPathSchema,
  sizeBytes: z.number().int().min(0).max(10_000_000),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  contentBase64: z.string().max(400_000).nullable(),
  omitted: z.boolean().default(false),
});

export const DiscoveryExperimentRunClaimSchema = z.object({
  connectorInstanceId: z.string().uuid().optional(),
});
export const DiscoveryExperimentRunStartSchema = z.object({
  connectorInstanceId: z.string().uuid().optional(),
});
export const DiscoveryExperimentRunCompleteSchema = z.object({
  connectorInstanceId: z.string().uuid().optional(),
  exitCode: z.number().int().min(0).max(255).nullable(),
  error: z.string().max(1000).optional(),
  log: z.string().max(200_000).default(''),
  artifacts: z.array(DiscoveryExperimentCompleteArtifactSchema).max(50).default([]),
});
