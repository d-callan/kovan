import { z } from 'zod';

/** How the caller can see a project: as its owner, an explicitly invited participant, or through full organization membership. */
export const ProjectAccessSchema = z.enum(['owner', 'participant', 'organization']);
export type ProjectAccess = z.infer<typeof ProjectAccessSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  orgId: z.string(),
  name: z.string(),
  summary: z.string(),
  color: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  archivedAt: z.string().nullable(),
  /** planning: the plan is being shaped; implementation: approved tasks execute. */
  mode: z.enum(['planning', 'implementation']),
  /** The workspace's zero-friction bucket: projectless creation lands here. Exactly one per workspace. */
  isDefault: z.boolean(),
  access: ProjectAccessSchema,
  /** Project owners and organization owner/admins may manage participants and invitations. */
  canManage: z.boolean(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const CreateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  summary: z.string().trim().max(2000).default(''),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .nullable()
    .default(null),
});

export const UpdateProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    summary: z.string().trim().max(2000),
    color: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .nullable(),
    archived: z.boolean(),
  })
  .partial();

export const ProjectParticipantSchema = z.object({
  projectId: z.string(),
  userId: z.string(),
  name: z.string(),
  githubLogin: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  email: z.string().nullable(),
  /** Owners manage the project; participants are explicitly invited collaborators. */
  role: z.enum(['owner', 'participant']),
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
});
export type ProjectParticipant = z.infer<typeof ProjectParticipantSchema>;

export const ProjectMessageSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  userId: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
});
export type ProjectMessage = z.infer<typeof ProjectMessageSchema>;

export const PostProjectMessageSchema = z.object({
  body: z.string().trim().min(1).max(10_000),
});

/** A decomposition batch: draft tasks only. They do not execute until a person makes them ready, picks one up, or delegates it. */
export const CreateProjectTaskDraftsSchema = z.object({
  tasks: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120),
        /** Scope, acceptance notes and context the person reviews before accepting the draft. */
        detail: z.string().trim().max(8000).default(''),
        /**
         * Zero-based positions of other tasks in this batch that must finish or be archived first.
         * Required even when empty so “independent” is an explicit ordering decision, not an omission.
         */
        after: z.array(z.number().int().min(0)).max(20),
        /** The person the proposal suggests should be accountable; null leaves ownership open. */
        ownerId: z.string().uuid().nullable().default(null),
      }),
    )
    .min(1)
    .max(20),
});
export type CreateProjectTaskDrafts = z.infer<typeof CreateProjectTaskDraftsSchema>;

/** Whether depends-on edges (task → the task it waits for) contain a cycle. */
export function taskDependencyGraphHasCycle(
  edges: readonly { taskId: string; dependsOnTaskId: string }[],
): boolean {
  const dependenciesByTask = new Map<string, string[]>();
  for (const edge of edges) {
    dependenciesByTask.set(edge.taskId, [
      ...(dependenciesByTask.get(edge.taskId) ?? []),
      edge.dependsOnTaskId,
    ]);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (taskId: string): boolean => {
    if (visited.has(taskId)) return false;
    if (visiting.has(taskId)) return true;
    visiting.add(taskId);
    for (const dependency of dependenciesByTask.get(taskId) ?? [])
      if (visit(dependency)) return true;
    visiting.delete(taskId);
    visited.add(taskId);
    return false;
  };
  for (const taskId of dependenciesByTask.keys()) if (visit(taskId)) return true;
  return false;
}

/**
 * The first problem in a batch's dependency graph, or null. Dependencies point inside the batch,
 * never duplicate or cycle; because tasks are created together, positions are their pre-creation ids.
 */
export function taskDraftGraphProblem(
  tasks: readonly { title: string; after: readonly number[] }[],
): string | null {
  for (const [index, task] of tasks.entries()) {
    const seen = new Set<number>();
    for (const dependency of task.after) {
      if (dependency === index) return `“${task.title}” cannot depend on itself.`;
      if (dependency < 0 || dependency >= tasks.length)
        return `“${task.title}” depends on a task outside the batch.`;
      if (seen.has(dependency)) return `“${task.title}” lists the same dependency twice.`;
      seen.add(dependency);
    }
  }
  const visiting = new Set<number>();
  const visited = new Set<number>();
  const cycle = (index: number): boolean => {
    if (visited.has(index)) return false;
    if (visiting.has(index)) return true;
    visiting.add(index);
    for (const dependency of tasks[index]?.after ?? []) if (cycle(dependency)) return true;
    visiting.delete(index);
    visited.add(index);
    return false;
  };
  for (let index = 0; index < tasks.length; index += 1)
    if (cycle(index)) return 'Task dependencies must not cycle.';
  return null;
}

export const ProjectPlanSchema = z.object({
  projectId: z.string(),
  /** The current revision number; 0 means no plan has ever been saved. */
  revision: z.number().int().min(0),
  body: z.string(),
  authorUserId: z.string().nullable(),
  authorName: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type ProjectPlan = z.infer<typeof ProjectPlanSchema>;

export const SaveProjectPlanSchema = z.object({
  /** The revision this save is based on; saving against a stale base conflicts honestly. */
  baseRevision: z.number().int().min(0),
  body: z.string().max(200_000),
});

/** Graduation state: which owner-role participants must approve, and who already has. */
export const ProjectGraduationSchema = z.object({
  projectId: z.string(),
  required: z.array(z.object({ userId: z.string(), name: z.string() })),
  approved: z.array(z.object({ userId: z.string(), name: z.string() })),
  /** True once every required approver has approved — at which point the project has graduated. */
  complete: z.boolean(),
});
export type ProjectGraduation = z.infer<typeof ProjectGraduationSchema>;

export const ProjectInviteSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  githubLogin: z.string().nullable(),
  email: z.string().nullable(),
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  /** The invite link, given once to whoever created it. */
  link: z.string().nullable().optional(),
});
export type ProjectInvite = z.infer<typeof ProjectInviteSchema>;

export interface ProjectInviteLookup {
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  projectName: string;
  workspaceName: string;
  organizationName: string;
  repoUrl: string | null;
  inviterName: string | null;
  sentTo: string;
  expiresAt: string;
}

export const CreateProjectInviteSchema = z
  .object({
    githubLogin: z
      .string()
      .trim()
      .regex(/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i, 'Not a valid GitHub username')
      .optional(),
    email: z.string().trim().email().optional(),
    expiresInDays: z.number().int().min(1).max(90).default(14),
  })
  .refine((v) => v.githubLogin || v.email, 'Give a GitHub username or an email');

/** Asking someone's AI teammate into the project conversation, pending their approval. */
export interface ProjectAgentRequest {
  id: string;
  projectId: string;
  status: 'pending' | 'approved' | 'declined';
  agentName: string;
  requesterName: string;
  /** The caller owns the teammate and must answer this one. */
  mine: boolean;
  createdAt: string;
}
