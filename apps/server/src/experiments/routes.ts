import {
  CreateExperimentSchema,
  UpdateExperimentSchema,
  PostExperimentMessageSchema,
  mentionedPeople,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { requireUser } from '../auth/guard.js';
import type { AppContext } from '../context.js';
import { enqueueOrStartMachineRun } from '../machineRunQueue.js';
import { aiAgents, taskParticipants, users, workspaces } from '../db/schema.js';

const OrgParams = z.object({ id: z.string().uuid() });
const ExperimentParams = z.object({ id: z.string().uuid() });
const ParticipantParams = z.object({ id: z.string().uuid(), userId: z.string().uuid() });

/**
 * Mention dispatch. Teammates the author owns execute immediately; mentioning someone else's
 * teammate creates an approval request for its owner instead — execution is the owner vouching
 * their machine and persona into the experiment, never silent.
 */
async function dispatchMentionedAgents(
  ctx: AppContext,
  experimentId: string,
  author: { id: string; name: string },
  text: string,
  messageId: string,
): Promise<void> {
  try {
    const all = await ctx.experiments.experimentAgents(experimentId, author.id);
    const mentioned = mentionedPeople(text, all);
    const own = mentioned.filter((a) => a.ownerId === author.id);
    const foreign = mentioned.filter((a) => a.ownerId !== author.id);
    for (const agent of own) await dispatchOne(ctx, experimentId, author, agent, text);
    if (foreign.length > 0) {
      await ctx.experiments.requestAgents(experimentId, messageId, author.id, foreign);
      ctx.hub.sendExperiment(experimentId, {
        type: 'experiment.changed',
        experimentId,
        artifact: 'agent-requests',
      });
    }
  } catch (error) {
    console.error(
      `experiment mention dispatch: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** One experiment agent execution: the continuous session plus a machine run with free-form directory access. */
async function dispatchOne(
  ctx: AppContext,
  experimentId: string,
  sponsor: { id: string; name: string },
  agent: { id: string; name: string; instructions: string },
  text: string,
): Promise<void> {
  try {
    const experiment = await ctx.experiments.executionTarget(experimentId);
    if (experiment.status !== 'active') return;
    const taskId = await ctx.experiments.planningSession(experimentId, sponsor.id, agent);
    await ctx.db
      .insert(taskParticipants)
      .values({ taskId, userId: agent.id, mode: 'join', hostId: sponsor.id })
      .onConflictDoUpdate({
        target: [taskParticipants.taskId, taskParticipants.userId],
        set: { mode: 'join', hostId: sponsor.id, leftAt: null },
      });
    const [workspace] = await ctx.db
      .select({ repoUrl: workspaces.repoUrl })
      .from(workspaces)
      .where(eq(workspaces.id, experiment.experimentsWorkspaceId));
    const context = await ctx.experiments.planningContext(experimentId);
    const persona = agent.instructions ? `\n\n## Your role\n\n${agent.instructions}` : '';
    const instructions = [
      `You are ${agent.name}, an AI teammate in the experiment "${experiment.title}". ${sponsor.name} called you into the experiment conversation. The experiment is free-form exploration, not an implementation project.${persona}`,
      `## Your experiment directory\n\nThe repository root contains a directory reserved for this experiment: \`${experiment.directory}\`. Treat that directory as the experiment's home. It is deliberately unstructured: create whatever notes, scripts, data, results, or other files are useful. You may read, write, edit, and run things inside that directory when asked. Do not impose a taxonomy. Avoid changing files outside that directory unless the person explicitly asks. Work happens on branch \`experiment/${experiment.directory}\`; Kovan publishes that branch, including uncommitted experiment output, when your turn ends. Put anything people should keep inside the experiment directory rather than only reporting it in chat.`,
      context,
      `## What ${sponsor.name} said to you\n\n${text}`,
      'Respond in the experiment conversation with what you did or learned. If asked to write files or run scripts, do that first and report concrete results, paths, and errors honestly.',
    ]
      .filter(Boolean)
      .join('\n\n---\n\n');
    await enqueueOrStartMachineRun(ctx.db, {
      taskId,
      instructions,
      agentUserId: agent.id,
      chooseMachine: () =>
        ctx.machines.chooseOrg(
          experiment.orgId,
          sponsor.id,
          'auto',
          { resume: true },
          workspace?.repoUrl ?? null,
        ),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`experiment mention dispatch for ${agent.name}: ${reason}`);
    try {
      const message = await ctx.experiments.postMessage(
        experimentId,
        agent.id,
        `Kovan could not start this experiment work: ${reason}`,
        { skipAccessCheck: true },
      );
      ctx.hub.sendExperiment(experimentId, { type: 'experiment.message', message });
    } catch (noticeError) {
      console.error(
        `experiment dispatch failure notice for ${agent.name}: ${noticeError instanceof Error ? noticeError.message : String(noticeError)}`,
      );
    }
  }
}

export function registerExperimentRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { audit } = ctx;
  const changed = (
    experimentId: string,
    artifact: 'experiment' | 'participants' | 'agent-requests' | 'execution',
  ) => {
    ctx.hub.sendExperiment(experimentId, { type: 'experiment.changed', experimentId, artifact });
  };

  app.get('/api/orgs/:id/experiments', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = OrgParams.parse(req.params);
    return { experiments: await ctx.experiments.list(id, user.id) };
  });

  app.post('/api/orgs/:id/experiments', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = OrgParams.parse(req.params);
    const body = CreateExperimentSchema.parse(req.body);
    const experiment = await ctx.experiments.create(id, user.id, body);
    await audit.record({
      orgId: experiment.orgId,
      actor: user,
      action: 'experiment.created',
      target: experiment.title,
      req,
    });
    ctx.hub.sendExperiment(experiment.id, {
      type: 'experiment.changed',
      experimentId: experiment.id,
      artifact: 'experiment',
    });
    return reply.code(201).send({ experiment });
  });

  app.get('/api/experiments/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    return { experiment: await ctx.experiments.get(id, user.id) };
  });

  app.patch('/api/experiments/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    const body = UpdateExperimentSchema.parse(req.body);
    const experiment = await ctx.experiments.update(id, user.id, body);
    await audit.record({
      orgId: experiment.orgId,
      actor: user,
      action: 'experiment.updated',
      target: experiment.title,
      meta: { fields: Object.keys(body).join(', ') },
      req,
    });
    changed(id, 'experiment');
    return { experiment };
  });

  app.post('/api/experiments/:id/archive', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    const experiment = await ctx.experiments.archive(id, user.id);
    await audit.record({
      orgId: experiment.orgId,
      actor: user,
      action: 'experiment.archived',
      target: experiment.title,
      req,
    });
    changed(id, 'experiment');
    return { experiment };
  });

  app.post('/api/experiments/:id/reopen', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    const experiment = await ctx.experiments.reopen(id, user.id);
    await audit.record({
      orgId: experiment.orgId,
      actor: user,
      action: 'experiment.reopened',
      target: experiment.title,
      req,
    });
    changed(id, 'experiment');
    return { experiment };
  });

  // The experiment home in one call: identity/access, participants, conversation and agent requests.
  app.get('/api/experiments/:id/home', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    const [experiment, participants, messages, agentRequests, execution, repository] =
      await Promise.all([
        ctx.experiments.get(id, user.id),
        ctx.experiments.participants(id, user.id),
        ctx.experiments.listMessages(id, user.id, 100),
        ctx.experiments.agentRequests(id, user.id),
        ctx.experiments.executionStatus(id, user.id),
        ctx.experiments.repositoryView(id, user.id),
      ]);
    return { experiment, participants, messages, agentRequests, execution, repository };
  });

  app.post('/api/experiments/:id/executions/:agentUserId/cancel', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, agentUserId } = z
      .object({ id: z.string().uuid(), agentUserId: z.string().uuid() })
      .parse(req.params);
    await ctx.experiments.cancelExecution(id, user.id, agentUserId);
    ctx.hub.sendExperiment(id, {
      type: 'experiment.changed',
      experimentId: id,
      artifact: 'execution',
    });
    return { ok: true };
  });

  // The owner's experiment-agent approval inbox: discovering a request must not itself require
  // experiment access, since collaborators can own agents without being participants.
  app.get('/api/me/experiment-agent-executions', async (req) => {
    const user = await requireUser(ctx, req);
    return { executions: await ctx.experiments.lentExecutions(user.id) };
  });

  app.get('/api/me/experiment-agent-requests', async (req) => {
    const user = await requireUser(ctx, req);
    return { requests: await ctx.experiments.inboxAgentRequests(user.id) };
  });

  app.get('/api/experiments/:id/agent-requests', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    return { requests: await ctx.experiments.agentRequests(id, user.id) };
  });

  // The owner answers. Approval dispatches exactly as if they had mentioned their own teammate.
  app.post('/api/experiment-agent-requests/:id/answer', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    const approved = await ctx.experiments.answerAgentRequest(id, user.id, approve);
    if (approved) {
      const [agentRow] = await ctx.db
        .select({ name: users.name, instructions: aiAgents.instructions })
        .from(aiAgents)
        .innerJoin(users, eq(users.id, aiAgents.userId))
        .where(and(eq(aiAgents.userId, approved.agentUserId), isNull(aiAgents.archivedAt)));
      if (agentRow)
        await dispatchOne(
          ctx,
          approved.experimentId,
          { id: user.id, name: approved.requesterName },
          { id: approved.agentUserId, name: agentRow.name, instructions: agentRow.instructions },
          approved.mentionText,
        );
      ctx.hub.sendExperiment(approved.experimentId, {
        type: 'experiment.changed',
        experimentId: approved.experimentId,
        artifact: 'agent-requests',
      });
    }
    return { ok: true };
  });

  app.get('/api/experiments/:id/messages', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    return { messages: await ctx.experiments.listMessages(id, user.id) };
  });

  app.post('/api/experiments/:id/messages', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    const body = PostExperimentMessageSchema.parse(req.body);
    const message = await ctx.experiments.postMessage(id, user.id, body.body);
    ctx.hub.sendExperiment(id, { type: 'experiment.message', message });
    void dispatchMentionedAgents(ctx, id, { id: user.id, name: user.name }, body.body, message.id);
    return reply.code(201).send({ message });
  });

  app.get('/api/experiments/:id/participants', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    return { participants: await ctx.experiments.participants(id, user.id) };
  });

  app.post('/api/experiments/:id/participants', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = ExperimentParams.parse(req.params);
    const body = z
      .object({
        userId: z.string().uuid(),
        role: z.enum(['owner', 'participant']).default('participant'),
      })
      .parse(req.body);
    await ctx.experiments.addParticipant(id, user.id, body.userId, body.role);
    await audit.record({
      orgId: (await ctx.experiments.require(id, user.id)).experiment.orgId,
      actor: user,
      action: 'experiment.participant_added',
      target: body.userId,
      meta: { role: body.role },
      req,
    });
    changed(id, 'participants');
    return reply.code(201).send({ participants: await ctx.experiments.participants(id, user.id) });
  });

  app.delete('/api/experiments/:id/participants/:userId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, userId } = ParticipantParams.parse(req.params);
    const access = await ctx.experiments.require(id, user.id);
    await ctx.experiments.removeParticipant(id, user.id, userId);
    await audit.record({
      orgId: access.experiment.orgId,
      actor: user,
      action: userId === user.id ? 'experiment.participant_left' : 'experiment.participant_removed',
      target: userId,
      req,
    });
    changed(id, 'participants');
    return { ok: true };
  });
}
