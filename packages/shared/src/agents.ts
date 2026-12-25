import { z } from 'zod';

// ---------- AI teammates, direct delegation and private learning ----------

export const PermissionModeSchema = z.enum(['plan', 'request', 'allow', 'full']);
export const EffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * An AI teammate: a workspace member like a person (it has a name, a role, a lane in sessions,
 * plan steps of its own), but no account to sign in with. It runs on the machine of whoever
 * puts it to work, on their provider key, and they pay for it.
 */
export interface AiAgent {
  /** Its member id (a user of kind "agent"). */
  id: string;
  workspaceId: string;
  name: string;
  model: string;
  effort: z.infer<typeof EffortSchema> | null;
  mode: z.infer<typeof PermissionModeSchema>;
  /** What it is good at and how it should work ("Writes tests first; keeps changes small"). */
  instructions: string;
  /** Its job title when it came from a catalog role ("Code reviewer"); null for a custom teammate. */
  role: string | null;
  /** USD a month its direct work may cost; null: no limit of its own. */
  monthlyLimit: number | null;
  /** What its work cost this calendar month (UTC). */
  monthSpent: number;
  createdBy: string | null;
  createdByName: string | null;
  archived: boolean;
  createdAt: string;
}

export const AgentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u, 'Use letters, numbers, spaces, dots, dashes');

const AI_AGENT_FIELDS = {
  name: AgentNameSchema,
  model: z.string().trim().min(1).max(200),
  effort: EffortSchema.nullable(),
  mode: PermissionModeSchema,
  instructions: z.string().max(60_000),
  role: z.string().trim().min(1).max(80).nullable(),
  monthlyLimit: z.number().min(0.01).max(100_000).nullable(),
};

export const CreateAiAgentSchema = z.object({
  ...AI_AGENT_FIELDS,
  effort: AI_AGENT_FIELDS.effort.default(null),
  mode: AI_AGENT_FIELDS.mode.default('allow'),
  instructions: AI_AGENT_FIELDS.instructions.default(''),
  role: AI_AGENT_FIELDS.role.default(null),
  monthlyLimit: AI_AGENT_FIELDS.monthlyLimit.default(null),
});

/** Only what is sent changes (zod 4 would fill a partial's defaults in, resetting the rest). */
export const UpdateAiAgentSchema = z.object(AI_AGENT_FIELDS).partial();

/** What an AI teammate's direct task cost (the machine running it reports as it goes). */
export const AgentSpendSchema = z.object({
  sessionId: z.string().uuid(),
  /** 0 asks only whether it may work. */
  amount: z.number().min(0).max(1000),
});

export interface AgentSpendReply {
  monthSpent: number;
  /** Why it must stop (its own limit, or the workspace's), or null. */
  over: string | null;
}

/**
 * Where a teammate called in with @ answers: the caller's agent conversation (their lane), or
 * the comment thread it was called into (its first comment).
 */
export const MentionReplySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('lane'), laneUserId: z.string().uuid() }),
  z.object({ kind: z.literal('comment'), commentId: z.string().uuid() }),
]);
export type MentionReply = z.infer<typeof MentionReplySchema>;

/** Calling an AI teammate into a conversation with @: the request and the conversation so far. */
export const MentionSchema = z.object({
  agentId: z.string().uuid(),
  text: z.string().trim().min(1).max(10_000),
  /** The conversation as the teammate should read it, cut to a readable size. */
  context: z.string().max(40_000).nullable().default(null),
  reply: MentionReplySchema,
});
export type Mention = z.infer<typeof MentionSchema>;

/**
 * How a called-in teammate's work on a request stands: working on it, answered (nothing
 * changed), changed (its change joined the session), failed, or stopped.
 */
export const MentionStatusSchema = z.enum(['working', 'answered', 'changed', 'failed', 'stopped']);
export type MentionStatus = z.infer<typeof MentionStatusSchema>;

/** The machine running a called-in teammate reports back to the conversation it was called into. */
export const MentionAnswerSchema = z.object({
  agentId: z.string().uuid(),
  /** The call it answers (the id `POST /api/sessions/:id/mention` gave). */
  requestId: z.string().min(1).max(100),
  /** Who called it in. */
  askerId: z.string().uuid(),
  reply: MentionReplySchema,
  status: MentionStatusSchema,
  /** Its answer (or why it failed); none while working. */
  text: z.string().max(20_000).nullable().default(null),
  /** What it was asked (sent when it starts), for a conversation that didn't see the call. */
  asked: z.string().max(10_000).nullable().default(null),
});
export type MentionAnswer = z.infer<typeof MentionAnswerSchema>;

/**
 * What agents spent in a workspace, for limits and estimates. Estimates come only from tasks
 * that actually ran here; with none, there is no estimate.
 */
export interface AgentSpendStats {
  monthSpent: number;
  monthLimit: number | null;
  /** Finished delegated tasks (done or failed) with a known spend. */
  tasks: number;
  perTask: { average: number; p90: number } | null;
}

/**
 * What a delegated task reads and writes, measured on finished tasks (2026-10: 57 small changes
 * with their tests, on GPT-5.6 Luna and Claude Haiku 5.5): each task's cost divided back by its
 * model's prices, as fresh input and output tokens. A typical task (the median) and a larger
 * one (about the 90th percentile).
 */
export const TASK_TOKENS = {
  typical: { input: 12_000, output: 1_200 },
  large: { input: 36_000, output: 3_600 },
} as const;

/** A task's cost on a model, from its prices (USD per million tokens). */
export function taskCostAt(pricing: { input: number; output: number }): {
  typical: number;
  large: number;
} {
  const at = (t: { input: number; output: number }) =>
    (t.input * pricing.input + t.output * pricing.output) / 1_000_000;
  return { typical: at(TASK_TOKENS.typical), large: at(TASK_TOKENS.large) };
}

/**
 * What agents learned. Knowledge comes only from checked task results and is shared with
 * the workspace; preferences about how a person likes to work stay private to them and
 * unverified until they accept them, and can be corrected or forgotten.
 */
export interface Learning {
  id: string;
  workspaceId: string;
  kind: 'knowledge' | 'preference';
  /** Whose preference it is (only they see it); null for shared knowledge. */
  ownerId: string | null;
  text: string;
  status: 'suggested' | 'accepted' | 'forgotten';
  verified: boolean;
  /** For knowledge: the checked task it came from. */
  evidence: string | null;
  createdAt: string;
  updatedAt: string;
}

export const CreateLearningSchema = z.object({
  kind: z.enum(['knowledge', 'preference']),
  text: z.string().trim().min(1).max(1000),
  /** Knowledge must come from a task whose checks passed. */
  evidence: z.string().max(1000).nullable().default(null),
  verified: z.boolean().default(false),
});

export const UpdateLearningSchema = z
  .object({
    text: z.string().trim().min(1).max(1000),
    status: z.enum(['accepted', 'forgotten']),
  })
  .partial();

