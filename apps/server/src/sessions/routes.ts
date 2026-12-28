import { randomUUID } from 'node:crypto';
import {
  EndTaskSchema,
  JoinTaskSchema,
  MergeTaskDraftsSchema,
  TaskChangesInputSchema,
  TaskPrSchema,
  StartTaskSchema,
  StartSubagentSchema,
  UpdateSubagentSchema,
  UpdateTaskDraftSchema,
  UpdateTaskLifecycleSchema,
  UpdateTaskOwnerSchema,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/guard.js';
import { authorize } from '../authz.js';
import type { AppContext } from '../context.js';

const TaskParams = z.object({ id: z.string() });
/** Routes that carry a diff (up to 400k characters, more once JSON-escaped). */
const DIFF_BODY = { bodyLimit: 1_500_000 };
const WorkspaceParams = z
  .object({ id: z.string().uuid() })
  .transform((p) => ({ workspaceId: p.id }));

export function registerTaskRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { sessions } = ctx;

  /** Picks the machine new work runs on, once the caller may start work there. */
  const chooseMachine = async (
    workspaceId: string,
    userId: string,
    choice: string,
    projectScoped: boolean,
    requirements: { harness?: string | null; model?: string | null; executable?: boolean } = {},
  ) => {
    if (!projectScoped) await authorize(ctx.db, workspaceId, userId, 'task.start');
    return ctx.machines.choose(workspaceId, userId, choice, requirements);
  };

  app.get('/api/workspaces/:id/tasks', async (req) => {
    const user = await requireUser(ctx, req);
    const { workspaceId } = WorkspaceParams.parse(req.params);
    const { status } = z
      .object({ status: z.enum(['active', 'ended']).default('active') })
      .parse(req.query);
    return { tasks: await sessions.list(workspaceId, user.id, status) };
  });

  app.post('/api/workspaces/:id/tasks', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { workspaceId } = WorkspaceParams.parse(req.params);
    const input = StartTaskSchema.parse(req.body);
    return ctx.idempotency.run(req, reply, `user:${user.id}`, async () => ({
      task: await sessions.create(
        workspaceId,
        user.id,
        input,
        input.machine
          ? await chooseMachine(workspaceId, user.id, input.machine, Boolean(input.projectId), {
              harness: input.machineHarness,
              model: input.machineModel,
              executable: Boolean(input.instructions),
            })
          : null,
      ),
    }));
  });

  app.get('/api/workspaces/:id/approvals', async (req) => {
    const user = await requireUser(ctx, req);
    const { workspaceId } = WorkspaceParams.parse(req.params);
    return { approvals: await sessions.pendingApprovals(workspaceId, user.id) };
  });

  app.get('/api/tasks/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    await sessions.visible(id, user.id);
    return { task: await sessions.view(id) };
  });

  app.post('/api/tasks/:id/join', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    return { task: await sessions.join(id, user.id, JoinTaskSchema.parse(req.body ?? {})) };
  });

  app.post('/api/tasks/:id/leave', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    return { task: await sessions.leave(id, user.id) };
  });

  app.post('/api/tasks/:id/end', DIFF_BODY, async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    return { task: await sessions.end(id, user.id, EndTaskSchema.parse(req.body ?? {})) };
  });

  app.patch('/api/tasks/:id/task-draft', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    const body = UpdateTaskDraftSchema.parse(req.body);
    return { task: await sessions.updateTaskDraft(id, user.id, body) };
  });

  app.post('/api/tasks/:id/task-draft/merge', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    const body = MergeTaskDraftsSchema.parse(req.body);
    return { task: await sessions.mergeTaskDrafts(id, user.id, body) };
  });

  app.patch('/api/tasks/:id/task-owner', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    const body = UpdateTaskOwnerSchema.parse(req.body);
    return { task: await sessions.setTaskOwner(id, user.id, body) };
  });

  app.patch('/api/tasks/:id/task-state', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    const body = UpdateTaskLifecycleSchema.parse(req.body);
    return { task: await sessions.setTaskState(id, user.id, body.state) };
  });

  app.delete('/api/tasks/:id', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    await sessions.remove(id, user.id);
    return reply.code(204).send();
  });

  app.get('/api/tasks/:id/replay', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    return { events: await sessions.replay(id, user.id) };
  });
  app.get('/api/tasks/:id/transcript', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    return { lanes: await sessions.transcript(id, user.id) };
  });

  app.get('/api/tasks/:id/diff', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    return { diff: await sessions.finalDiff(id, user.id) };
  });

  app.get('/api/tasks/:id/changes', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    return { changes: await sessions.changes(id, user.id) };
  });
  app.put('/api/tasks/:id/changes', DIFF_BODY, async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    await sessions.putChanges(id, user.id, TaskChangesInputSchema.parse(req.body ?? {}));
    return { ok: true };
  });

  // ---------- activity, locks, takeovers, outcomes ----------

  app.get('/api/tasks/:id/activity', async (req) => {
    const user = await requireUser(ctx, req);
    return { activity: await sessions.listActivity(TaskParams.parse(req.params).id, user.id) };
  });

  const Path = z.object({ path: z.string().min(1).max(500) });
  app.get('/api/tasks/:id/locks', async (req) => {
    const user = await requireUser(ctx, req);
    return { locks: await ctx.flow.locks(TaskParams.parse(req.params).id, user.id) };
  });
  app.post('/api/tasks/:id/locks', async (req) => {
    const user = await requireUser(ctx, req);
    const { path } = Path.parse(req.body);
    return { locks: await ctx.flow.lock(TaskParams.parse(req.params).id, user.id, path) };
  });
  app.post('/api/tasks/:id/unlock', async (req) => {
    const user = await requireUser(ctx, req);
    const { path } = Path.parse(req.body);
    return { locks: await ctx.flow.unlock(TaskParams.parse(req.params).id, user.id, path) };
  });
  app.get('/api/workspaces/:id/locks', async (req) => {
    const user = await requireUser(ctx, req);
    return {
      locks: await ctx.flow.workspaceLocks(WorkspaceParams.parse(req.params).workspaceId, user.id),
    };
  });
  app.get('/api/workspaces/:id/flow', async (req) => {
    const user = await requireUser(ctx, req);
    return ctx.flow.alerts(WorkspaceParams.parse(req.params).workspaceId, user.id);
  });

  const Context = z.object({
    lastPrompts: z.array(z.string().max(4000)).max(5),
    lastReply: z.string().max(8000).nullable(),
    touchedFiles: z.array(z.string().max(500)).max(50),
    reason: z.string().max(300),
  });
  const Snapshot = z.object({
    sha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .nullable(),
    ref: z.string().max(300).nullable(),
  });
  app.post('/api/tasks/:id/takeover', async (req) => {
    const user = await requireUser(ctx, req);
    const { laneUserId } = z.object({ laneUserId: z.string() }).parse(req.body);
    return {
      handoff: await ctx.flow.takeover(TaskParams.parse(req.params).id, user.id, laneUserId),
    };
  });
  app.post('/api/tasks/:id/handoff', async (req) => {
    const user = await requireUser(ctx, req);
    const body = z
      .object({ toUserId: z.string(), snapshot: Snapshot, context: Context })
      .parse(req.body);
    return {
      handoff: await ctx.flow.handoff(
        TaskParams.parse(req.params).id,
        user.id,
        body.toUserId,
        body.snapshot,
        body.context,
      ),
    };
  });
  app.post('/api/handoffs/:id/ready', async (req) => {
    const user = await requireUser(ctx, req);
    const body = z.object({ snapshot: Snapshot, context: Context }).parse(req.body);
    return {
      handoff: await ctx.flow.ready(
        TaskParams.parse(req.params).id,
        user.id,
        body.snapshot,
        body.context,
      ),
    };
  });
  app.post('/api/handoffs/:id/accept', async (req) => {
    const user = await requireUser(ctx, req);
    return ctx.flow.accept(TaskParams.parse(req.params).id, user.id);
  });
  app.post('/api/handoffs/:id/decline', async (req) => {
    const user = await requireUser(ctx, req);
    return { handoff: await ctx.flow.decline(TaskParams.parse(req.params).id, user.id) };
  });
  app.post('/api/outcomes/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { status } = z
      .object({ status: z.enum(['succeeded', 'failed', 'not_run']) })
      .parse(req.body);
    return { outcome: await ctx.flow.record(TaskParams.parse(req.params).id, user.id, status) };
  });

  // Guidance from an app that isn't the lane's machine (the phone): the server passes it on.
  app.post('/api/tasks/:id/steer', async (req) => {
    const user = await requireUser(ctx, req);
    const body = z
      .object({ laneUserId: z.string(), text: z.string().trim().min(1).max(10_000) })
      .parse(req.body);
    const id = randomUUID();
    await ctx.flow.steer(TaskParams.parse(req.params).id, user.id, body.laneUserId, id, body.text);
    return { id };
  });

  app.post('/api/tasks/:id/approvals', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    const body = z
      .object({ laneUserId: z.string(), requestId: z.string().max(200), approved: z.boolean() })
      .parse(req.body);
    return {
      approval: await sessions.answer(id, user.id, body.laneUserId, body.requestId, body.approved),
    };
  });

  // ---------- subagents and the pull request ----------

  app.get('/api/tasks/:id/subagents', async (req) => {
    const user = await requireUser(ctx, req);
    return { subagents: await ctx.subagents.list(TaskParams.parse(req.params).id, user.id) };
  });
  app.post('/api/tasks/:id/subagents', async (req) => {
    const user = await requireUser(ctx, req);
    const input = StartSubagentSchema.parse(req.body);
    return ctx.subagents.start(TaskParams.parse(req.params).id, user.id, input);
  });
  app.patch('/api/subagents/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const patch = UpdateSubagentSchema.parse(req.body);
    return {
      subagent: await ctx.subagents.update(TaskParams.parse(req.params).id, user.id, patch),
    };
  });
  app.post('/api/subagents/:id/integrate', async (req) => {
    const user = await requireUser(ctx, req);
    return { subagent: await ctx.subagents.integrate(TaskParams.parse(req.params).id, user.id) };
  });
  app.post('/api/tasks/:id/pr', DIFF_BODY, async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = TaskParams.parse(req.params);
    const body = TaskPrSchema.extend({
      diff: z.string().max(400_000).nullable().default(null),
    }).parse(req.body);
    const { diff, ...pr } = body;
    await ctx.subagents.setPr(id, user.id, pr, diff);
    return { task: await sessions.view(id) };
  });
}
