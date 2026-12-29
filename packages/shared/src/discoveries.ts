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
