import {
  CreateDiscoverySchema,
  UpdateDiscoverySchema,
  PostDiscoveryMessageSchema,
  SaveDiscoveryNoteSchema,
  CreateDiscoveryQuestionSchema,
  UpdateDiscoveryQuestionSchema,
  AnswerDiscoveryQuestionSchema,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/guard.js';
import type { AppContext } from '../context.js';

const OrgParams = z.object({ id: z.string().uuid() });
const DiscoveryParams = z.object({ id: z.string().uuid() });
const ParticipantParams = z.object({ id: z.string().uuid(), userId: z.string().uuid() });

export function registerDiscoveryRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { audit } = ctx;

  app.get('/api/orgs/:id/discoveries', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = OrgParams.parse(req.params);
    return { discoveries: await ctx.discoveries.list(id, user.id) };
  });

  app.post('/api/orgs/:id/discoveries', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = OrgParams.parse(req.params);
    const body = CreateDiscoverySchema.parse(req.body);
    const discovery = await ctx.discoveries.create(id, user.id, body);
    await audit.record({
      orgId: discovery.orgId,
      actor: user,
      action: 'discovery.created',
      target: discovery.title,
      req,
    });
    return reply.code(201).send({ discovery });
  });

  app.get('/api/discoveries/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { discovery: await ctx.discoveries.get(id, user.id) };
  });

  app.patch('/api/discoveries/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = UpdateDiscoverySchema.parse(req.body);
    const discovery = await ctx.discoveries.update(id, user.id, body);
    await audit.record({
      orgId: discovery.orgId,
      actor: user,
      action: 'discovery.updated',
      target: discovery.title,
      meta: { fields: Object.keys(body).join(', ') },
      req,
    });
    return { discovery };
  });

  app.post('/api/discoveries/:id/abandon', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const discovery = await ctx.discoveries.abandon(id, user.id);
    await audit.record({
      orgId: discovery.orgId,
      actor: user,
      action: 'discovery.abandoned',
      target: discovery.title,
      req,
    });
    return { discovery };
  });

  app.post('/api/discoveries/:id/reopen', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const discovery = await ctx.discoveries.reopen(id, user.id);
    await audit.record({
      orgId: discovery.orgId,
      actor: user,
      action: 'discovery.reopened',
      target: discovery.title,
      req,
    });
    return { discovery };
  });

  // The discovery home in one call: identity/access, participants, conversation and current note.
  app.get('/api/discoveries/:id/home', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const [discovery, participants, messages, note, questions] = await Promise.all([
      ctx.discoveries.get(id, user.id),
      ctx.discoveries.participants(id, user.id),
      ctx.discoveries.listMessages(id, user.id, 100),
      ctx.discoveries.getNote(id, user.id),
      ctx.discoveries.listQuestions(id, user.id),
    ]);
    return { discovery, participants, messages, note, questions };
  });

  app.get('/api/discoveries/:id/messages', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { messages: await ctx.discoveries.listMessages(id, user.id) };
  });

  app.post('/api/discoveries/:id/messages', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = PostDiscoveryMessageSchema.parse(req.body);
    const message = await ctx.discoveries.postMessage(id, user.id, body.body);
    return reply.code(201).send({ message });
  });

  app.get('/api/discoveries/:id/note', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { note: await ctx.discoveries.getNote(id, user.id) };
  });

  app.put('/api/discoveries/:id/note', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = SaveDiscoveryNoteSchema.parse(req.body);
    return { note: await ctx.discoveries.saveNote(id, user.id, body.baseRevision, body.body) };
  });

  app.get('/api/discoveries/:id/questions', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { questions: await ctx.discoveries.listQuestions(id, user.id) };
  });

  app.post('/api/discoveries/:id/questions', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = CreateDiscoveryQuestionSchema.parse(req.body);
    const question = await ctx.discoveries.createQuestion(id, user.id, body);
    return reply.code(201).send({ question });
  });

  app.patch('/api/discovery-questions/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = UpdateDiscoveryQuestionSchema.parse(req.body);
    return { question: await ctx.discoveries.updateQuestion(id, user.id, body) };
  });

  app.post('/api/discovery-questions/:id/answer', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = AnswerDiscoveryQuestionSchema.parse(req.body);
    return { question: await ctx.discoveries.answerQuestion(id, user.id, body.answer) };
  });

  app.post('/api/discovery-questions/:id/abandon', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { question: await ctx.discoveries.abandonQuestion(id, user.id) };
  });

  app.post('/api/discovery-questions/:id/reopen', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { question: await ctx.discoveries.reopenQuestion(id, user.id) };
  });

  app.get('/api/discoveries/:id/participants', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { participants: await ctx.discoveries.participants(id, user.id) };
  });

  app.post('/api/discoveries/:id/participants', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = z
      .object({
        userId: z.string().uuid(),
        role: z.enum(['owner', 'participant']).default('participant'),
      })
      .parse(req.body);
    await ctx.discoveries.addParticipant(id, user.id, body.userId, body.role);
    await audit.record({
      orgId: (await ctx.discoveries.require(id, user.id)).discovery.orgId,
      actor: user,
      action: 'discovery.participant_added',
      target: body.userId,
      meta: { role: body.role },
      req,
    });
    return reply.code(201).send({ participants: await ctx.discoveries.participants(id, user.id) });
  });

  app.delete('/api/discoveries/:id/participants/:userId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, userId } = ParticipantParams.parse(req.params);
    const access = await ctx.discoveries.require(id, user.id);
    await ctx.discoveries.removeParticipant(id, user.id, userId);
    await audit.record({
      orgId: access.discovery.orgId,
      actor: user,
      action: userId === user.id ? 'discovery.participant_left' : 'discovery.participant_removed',
      target: userId,
      req,
    });
    return { ok: true };
  });
}
