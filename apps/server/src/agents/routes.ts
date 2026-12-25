import {
  AgentSpendSchema,
  CreateAiAgentSchema,
  CreateLearningSchema,
  MentionAnswerSchema,
  MentionSchema,
  UpdateAiAgentSchema,
  UpdateLearningSchema,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireUser } from '../auth/guard.js';
import type { AppContext } from '../context.js';

const Id = z.object({ id: z.string() });
const WorkspaceId = z.object({ id: z.string().uuid() });

export function registerAgentRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { agents } = ctx;

  app.get('/api/workspaces/:id/agents', async (req) => {
    const user = await requireUser(ctx, req);
    return { agents: await agents.listAgents(WorkspaceId.parse(req.params).id, user.id) };
  });
  app.post('/api/workspaces/:id/agents', async (req) => {
    const user = await requireUser(ctx, req);
    const input = CreateAiAgentSchema.parse(req.body);
    const agent = await agents.createAgent(WorkspaceId.parse(req.params).id, user.id, input);
    await ctx.audit.record({
      workspaceId: agent.workspaceId,
      actor: user,
      action: 'agent.created',
      target: agent.name,
      req,
    });
    return { agent };
  });
  app.patch('/api/agents/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const patch = UpdateAiAgentSchema.parse(req.body);
    const agent = await agents.updateAgent(Id.parse(req.params).id, user.id, patch);
    await ctx.audit.record({
      workspaceId: agent.workspaceId,
      actor: user,
      action: 'agent.updated',
      target: agent.name,
      meta: { fields: Object.keys(patch).join(', ') },
      req,
    });
    return { agent };
  });
  app.post('/api/agents/:id/spend', async (req) => {
    const user = await requireUser(ctx, req);
    return agents.agentSpent(Id.parse(req.params).id, user.id, AgentSpendSchema.parse(req.body));
  });
  app.delete('/api/agents/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const gone = await agents.archiveAgent(Id.parse(req.params).id, user.id);
    await ctx.audit.record({
      workspaceId: gone.workspaceId,
      actor: user,
      action: 'agent.deleted',
      target: gone.name,
      req,
    });
    return { ok: true };
  });
  app.post('/api/sessions/:id/agents', async (req) => {
    const user = await requireUser(ctx, req);
    const input = z
      .object({
        agentId: z.string().uuid(),
        harness: z.string().max(40).nullable().default(null),
        model: z.string().max(200).nullable().default(null),
      })
      .parse(req.body);
    const { id } = Id.parse(req.params);
    await agents.addToSession(id, user.id, input.agentId, {
      harness: input.harness,
      model: input.model,
    });
    return { session: await ctx.sessions.view(id) };
  });
  app.patch('/api/sessions/:id/agents/:agentId/execution', async (req) => {
    const user = await requireUser(ctx, req);
    const params = z.object({ id: z.string(), agentId: z.string().uuid() }).parse(req.params);
    const input = z
      .object({
        harness: z.string().trim().min(1).max(40),
        model: z.string().trim().min(1).max(200),
      })
      .parse(req.body);
    await agents.updateExecution(params.id, user.id, params.agentId, input);
    return { session: await ctx.sessions.view(params.id) };
  });
  app.post('/api/sessions/:id/mention', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = Id.parse(req.params);
    const mention = MentionSchema.parse(req.body);
    await agents.callIn(id, user.id, mention);
    const requestId = randomUUID();
    await ctx.flow.steer(id, user.id, mention.agentId, requestId, mention.text, {
      context: mention.context,
      reply: mention.reply,
    });
    return { id: requestId };
  });
  app.post('/api/sessions/:id/mention/answer', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = Id.parse(req.params);
    await agents.answerCall(id, user.id, MentionAnswerSchema.parse(req.body), (c) =>
      ctx.collab.createComment(c.workspaceId, c.agentId, {
        sessionId: c.sessionId,
        parentId: c.parentId,
        anchor: c.anchor,
        kind: 'comment',
        body: c.body,
        proposal: null,
      }),
    );
    return { ok: true };
  });
  app.post('/api/sessions/:id/agents/:agentId/leave', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, agentId } = z.object({ id: z.string(), agentId: z.string() }).parse(req.params);
    await agents.removeFromSession(id, user.id, agentId);
    return { session: await ctx.sessions.view(id) };
  });
  app.get('/api/workspaces/:id/agent-spend', async (req) => {
    const user = await requireUser(ctx, req);
    return { stats: await agents.spendStats(Id.parse(req.params).id, user.id) };
  });
  app.get('/api/workspaces/:id/learnings', async (req) => {
    const user = await requireUser(ctx, req);
    return { learnings: await agents.listLearnings(WorkspaceId.parse(req.params).id, user.id) };
  });
  app.post('/api/workspaces/:id/learnings', async (req) => {
    const user = await requireUser(ctx, req);
    const input = CreateLearningSchema.parse(req.body);
    return { learning: await agents.learn(WorkspaceId.parse(req.params).id, user.id, input) };
  });
  app.patch('/api/learnings/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const patch = UpdateLearningSchema.parse(req.body);
    return { learning: await agents.updateLearning(Id.parse(req.params).id, user.id, patch) };
  });
}
