import {
  CreateDiscoverySchema,
  UpdateDiscoverySchema,
  PostDiscoveryMessageSchema,
  SaveDiscoveryNoteSchema,
  CreateDiscoveryQuestionSchema,
  UpdateDiscoveryQuestionSchema,
  AnswerDiscoveryQuestionSchema,
  CreateDiscoveryDecisionSchema,
  UpdateDiscoveryDecisionSchema,
  ResolveDiscoveryDecisionSchema,
  CreateDiscoveryExperimentProposalSchema,
  UpdateDiscoveryExperimentProposalSchema,
  ResolveDiscoveryExperimentProposalSchema,
  CreateDiscoveryExperimentRunSchema,
  GraduateDiscoverySchema,
  mentionedPeople,
  isFullOrgRole,
  normalizeRepoUrl,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { requireUser } from '../auth/guard.js';
import { badRequest, conflict, forbidden } from '../errors.js';
import type { AppContext } from '../context.js';
import {
  aiAgents,
  machineRuns,
  orgMembers,
  projectPlanRevisions,
  projects,
  workspaceMembers,
  workspaces,
  taskParticipants,
  users,
} from '../db/schema.js';

const OrgParams = z.object({ id: z.string().uuid() });
const DiscoveryParams = z.object({ id: z.string().uuid() });
const ParticipantParams = z.object({ id: z.string().uuid(), userId: z.string().uuid() });

/**
 * Mention dispatch. Teammates the author owns execute immediately; mentioning someone else's
 * teammate creates an approval request for its owner instead — execution is the owner vouching
 * their machine and persona into the discovery, never silent.
 */
async function dispatchMentionedAgents(
  ctx: AppContext,
  discoveryId: string,
  author: { id: string; name: string },
  text: string,
  messageId: string,
): Promise<void> {
  try {
    const all = await ctx.discoveries.brainwavesAgents(discoveryId, author.id);
    const mentioned = mentionedPeople(text, all);
    const own = mentioned.filter((a) => a.ownerId === author.id);
    const foreign = mentioned.filter((a) => a.ownerId !== author.id);
    for (const agent of own) await dispatchOne(ctx, discoveryId, author, agent, text);
    if (foreign.length > 0) {
      await ctx.discoveries.requestAgents(discoveryId, messageId, author.id, foreign);
      ctx.hub.sendDiscovery(discoveryId, {
        type: 'discovery.changed',
        discoveryId,
        artifact: 'agent-requests',
      });
    }
  } catch (error) {
    console.error(
      `discovery mention dispatch: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** One discovery critique execution: the continuous session plus a machine run with context. */
async function dispatchOne(
  ctx: AppContext,
  discoveryId: string,
  sponsor: { id: string; name: string },
  agent: { id: string; name: string; instructions: string },
  text: string,
): Promise<void> {
  try {
    const taskId = await ctx.discoveries.planningSession(discoveryId, sponsor.id, agent);
    await ctx.db
      .insert(taskParticipants)
      .values({ taskId, userId: agent.id, mode: 'join', hostId: sponsor.id })
      .onConflictDoUpdate({
        target: [taskParticipants.taskId, taskParticipants.userId],
        set: { mode: 'join', hostId: sponsor.id, leftAt: null },
      });
    const access = await ctx.discoveries.require(discoveryId, sponsor.id);
    const machineId = await ctx.machines.chooseOrg(access.discovery.orgId, sponsor.id, 'auto', {
      resume: true,
    });
    const context = await ctx.discoveries.planningContext(discoveryId);
    const persona = agent.instructions ? `\n\n## Your role\n\n${agent.instructions}` : '';
    const instructions = [
      `You are ${agent.name}, an AI teammate in the discovery "${access.discovery.title}". You are critiquing and developing research ideas — not implementing a project. ${sponsor.name} called you into the discovery conversation.${persona}`,
      context,
      `## What ${sponsor.name} said to you\n\n${text}`,
      'Respond with analysis, critique, research questions, decisions, or experiment proposals as your working output. Be concrete and evidence-oriented. Do not write code or change files — this is exploration; the repository is context, not a work target.',
    ]
      .filter(Boolean)
      .join('\n\n---\n\n');
    const [open] = await ctx.db
      .select()
      .from(machineRuns)
      .where(
        and(
          eq(machineRuns.taskId, taskId),
          inArray(machineRuns.status, ['queued', 'claimed', 'running']),
        ),
      )
      .limit(1);
    if (open) {
      await ctx.db
        .update(machineRuns)
        .set({ instructions, agentUserId: agent.id, updatedAt: new Date() })
        .where(eq(machineRuns.id, open.id));
    } else {
      await ctx.db
        .insert(machineRuns)
        .values({ taskId, machineId, instructions, agentUserId: agent.id });
    }
  } catch (error) {
    console.error(
      `discovery mention dispatch for ${agent.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function registerDiscoveryRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { audit } = ctx;
  const changed = (
    discoveryId: string,
    artifact:
      | 'discovery'
      | 'participants'
      | 'note'
      | 'questions'
      | 'decisions'
      | 'experiment-proposals'
      | 'agent-requests'
      | 'experiment-runs',
  ) => {
    ctx.hub.sendDiscovery(discoveryId, { type: 'discovery.changed', discoveryId, artifact });
    ctx.discoveryFileSync.schedule(discoveryId);
  };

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
    ctx.hub.sendDiscovery(discovery.id, {
      type: 'discovery.changed',
      discoveryId: discovery.id,
      artifact: 'discovery',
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
    changed(id, 'discovery');
    return { discovery };
  });

  app.post('/api/discoveries/:id/graduate', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const input = GraduateDiscoverySchema.parse(req.body);
    const access = await ctx.discoveries.requireManage(id, user.id);
    if (access.discovery.status === 'graduated')
      throw conflict('This discovery has already graduated.');
    let project: { id: string; workspaceId: string };
    if (input.projectId)
      project = (await ctx.projects.requireManage(input.projectId, user.id)).project;
    else if (input.workspaceId)
      project = await ctx.projects.create(input.workspaceId, user.id, {
        name: (await ctx.discoveries.get(id, user.id)).title,
        summary: `Graduated discovery ${id}`,
        color: null,
      });
    else {
      const [membership] = await ctx.db
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, access.discovery.orgId), eq(orgMembers.userId, user.id)));
      if (!isFullOrgRole(membership?.role))
        throw forbidden('Only full organization members can create a workspace during graduation.');
      const spec = input.newWorkspace!;
      const repoUrl = spec.repoUrl === null ? null : normalizeRepoUrl(spec.repoUrl);
      if (spec.repoUrl !== null && !repoUrl)
        throw badRequest('repoUrl is not a git remote address');
      if (repoUrl) {
        const [existing] = await ctx.db
          .select()
          .from(workspaces)
          .where(
            and(eq(workspaces.orgId, access.discovery.orgId), eq(workspaces.repoUrl, repoUrl)),
          );
        if (existing)
          throw conflict('This repository already has a workspace in the organization.');
      }
      project = await ctx.db.transaction(async (tx) => {
        const [workspace] = await tx
          .insert(workspaces)
          .values({
            orgId: access.discovery.orgId,
            name: spec.name,
            repoUrl,
            defaultBranch: spec.defaultBranch,
            createdBy: user.id,
          })
          .returning();
        await tx
          .insert(workspaceMembers)
          .values({ workspaceId: workspace!.id, userId: user.id, role: 'owner' });
        const [defaultProject] = await tx
          .insert(projects)
          .values({
            orgId: access.discovery.orgId,
            workspaceId: workspace!.id,
            name: workspace!.name,
            mode: 'implementation',
            isDefault: true,
            createdBy: user.id,
          })
          .returning();
        return defaultProject!;
      });
      await ctx.apiKeys.joinNewWorkspace(project.workspaceId, access.discovery.orgId);
      ctx.hub.sendUser(user.id, {
        type: 'membership',
        workspaceId: project.workspaceId,
        role: 'owner',
      });
      await audit.record({
        orgId: access.discovery.orgId,
        workspaceId: project.workspaceId,
        actor: user,
        action: 'workspace.created',
        target: spec.name,
        req,
      });
    }
    const rows = await ctx.db.select().from(projects).where(eq(projects.id, project.id));
    const discovery = await ctx.discoveries.graduate(id, user.id, rows[0]!);
    await audit.record({
      orgId: discovery.orgId,
      workspaceId: project.workspaceId,
      actor: user,
      action: 'discovery.graduated',
      target: discovery.title,
      meta: { projectId: project.id },
      req,
    });
    changed(id, 'discovery');
    const [latestPlan] = await ctx.db
      .select({ revision: projectPlanRevisions.revision })
      .from(projectPlanRevisions)
      .where(eq(projectPlanRevisions.projectId, project.id))
      .orderBy(desc(projectPlanRevisions.revision))
      .limit(1);
    ctx.hub.sendProject(project.workspaceId, project.id, {
      type: 'project.plan',
      projectId: project.id,
      revision: latestPlan?.revision ?? 0,
    });
    ctx.hub.sendProject(project.workspaceId, project.id, {
      type: 'project.tasks',
      projectId: project.id,
    });
    return { discovery, project };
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
    changed(id, 'discovery');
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
    changed(id, 'discovery');
    return { discovery };
  });

  // The discovery home in one call: identity/access, participants, conversation and current note.
  app.get('/api/discoveries/:id/home', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const [
      discovery,
      participants,
      messages,
      note,
      questions,
      decisions,
      experimentProposals,
      fileSync,
      agentRequests,
      experimentRuns,
    ] = await Promise.all([
      ctx.discoveries.get(id, user.id),
      ctx.discoveries.participants(id, user.id),
      ctx.discoveries.listMessages(id, user.id, 100),
      ctx.discoveries.getNote(id, user.id),
      ctx.discoveries.listQuestions(id, user.id),
      ctx.discoveries.listDecisions(id, user.id),
      ctx.discoveries.listExperimentProposals(id, user.id),
      ctx.discoveryFileSync.get(id),
      ctx.discoveries.agentRequests(id, user.id),
      ctx.discoveryExperiments.list(id, user.id),
    ]);
    return {
      discovery,
      participants,
      messages,
      note,
      questions,
      decisions,
      experimentProposals,
      fileSync,
      agentRequests,
      experimentRuns,
    };
  });

  app.get('/api/discoveries/:id/file-sync', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    await ctx.discoveries.require(id, user.id);
    return { fileSync: await ctx.discoveryFileSync.get(id) };
  });

  app.post('/api/discoveries/:id/file-sync', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const access = await ctx.discoveries.requireManage(id, user.id);
    const fileSync = await ctx.discoveryFileSync.syncNow(id);
    await audit.record({
      orgId: access.discovery.orgId,
      actor: user,
      action: 'discovery.file_sync_requested',
      target: access.discovery.title,
      meta: { status: fileSync?.status ?? 'missing' },
      req,
    });
    return { fileSync };
  });

  app.get('/api/discoveries/:id/experiment-runs', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { runs: await ctx.discoveryExperiments.list(id, user.id) };
  });

  app.post('/api/discoveries/:id/experiment-runs', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = CreateDiscoveryExperimentRunSchema.parse(req.body);
    const run = await ctx.discoveryExperiments.create(id, user.id, body);
    const access = await ctx.discoveries.require(id, user.id);
    await audit.record({
      orgId: access.discovery.orgId,
      actor: user,
      action: 'discovery.experiment_run_created',
      target: run.title,
      meta: { machineId: run.machineId, proposalId: run.proposalId ?? '' },
      req,
    });
    changed(id, 'experiment-runs');
    return reply.code(201).send({ run });
  });

  app.get('/api/discovery-experiment-runs/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return ctx.discoveryExperiments.detail(id, user.id);
  });

  app.post('/api/discovery-experiment-runs/:id/cancel', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const run = await ctx.discoveryExperiments.cancel(id, user.id);
    const access = await ctx.discoveries.require(run.discoveryId, user.id);
    await audit.record({
      orgId: access.discovery.orgId,
      actor: user,
      action: 'discovery.experiment_run_cancelled',
      target: run.title,
      req,
    });
    changed(run.discoveryId, 'experiment-runs');
    return { run };
  });

  app.get('/api/discoveries/:id/agent-requests', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { requests: await ctx.discoveries.agentRequests(id, user.id) };
  });

  // The owner answers. Approval dispatches exactly as if they had mentioned their own teammate.
  app.post('/api/discovery-agent-requests/:id/answer', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    const approved = await ctx.discoveries.answerAgentRequest(id, user.id, approve);
    if (approved) {
      const [agentRow] = await ctx.db
        .select({ name: users.name, instructions: aiAgents.instructions })
        .from(aiAgents)
        .innerJoin(users, eq(users.id, aiAgents.userId))
        .where(and(eq(aiAgents.userId, approved.agentUserId), isNull(aiAgents.archivedAt)));
      if (agentRow)
        await dispatchOne(
          ctx,
          approved.discoveryId,
          { id: user.id, name: approved.requesterName },
          { id: approved.agentUserId, name: agentRow.name, instructions: agentRow.instructions },
          approved.mentionText,
        );
      ctx.hub.sendDiscovery(approved.discoveryId, {
        type: 'discovery.changed',
        discoveryId: approved.discoveryId,
        artifact: 'agent-requests',
      });
    }
    return { ok: true };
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
    ctx.hub.sendDiscovery(id, { type: 'discovery.message', message });
    ctx.discoveryFileSync.schedule(id);
    void dispatchMentionedAgents(ctx, id, { id: user.id, name: user.name }, body.body, message.id);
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
    const note = await ctx.discoveries.saveNote(id, user.id, body.baseRevision, body.body);
    changed(id, 'note');
    return { note };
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
    changed(id, 'questions');
    return reply.code(201).send({ question });
  });

  app.patch('/api/discovery-questions/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = UpdateDiscoveryQuestionSchema.parse(req.body);
    const question = await ctx.discoveries.updateQuestion(id, user.id, body);
    changed(question.discoveryId, 'questions');
    return { question };
  });

  app.post('/api/discovery-questions/:id/answer', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = AnswerDiscoveryQuestionSchema.parse(req.body);
    const question = await ctx.discoveries.answerQuestion(id, user.id, body.answer);
    changed(question.discoveryId, 'questions');
    return { question };
  });

  app.post('/api/discovery-questions/:id/abandon', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const question = await ctx.discoveries.abandonQuestion(id, user.id);
    changed(question.discoveryId, 'questions');
    return { question };
  });

  app.post('/api/discovery-questions/:id/reopen', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const question = await ctx.discoveries.reopenQuestion(id, user.id);
    changed(question.discoveryId, 'questions');
    return { question };
  });

  app.get('/api/discoveries/:id/decisions', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { decisions: await ctx.discoveries.listDecisions(id, user.id) };
  });

  app.post('/api/discoveries/:id/decisions', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = CreateDiscoveryDecisionSchema.parse(req.body);
    const decision = await ctx.discoveries.createDecision(id, user.id, body);
    changed(id, 'decisions');
    return reply.code(201).send({ decision });
  });

  app.patch('/api/discovery-decisions/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = UpdateDiscoveryDecisionSchema.parse(req.body);
    const decision = await ctx.discoveries.updateDecision(id, user.id, body);
    changed(decision.discoveryId, 'decisions');
    return { decision };
  });

  for (const action of ['decide', 'reject', 'supersede'] as const) {
    app.post(`/api/discovery-decisions/:id/${action}`, async (req) => {
      const user = await requireUser(ctx, req);
      const { id } = DiscoveryParams.parse(req.params);
      const body = ResolveDiscoveryDecisionSchema.parse(req.body);
      const method =
        action === 'decide'
          ? ctx.discoveries.decideDecision
          : action === 'reject'
            ? ctx.discoveries.rejectDecision
            : ctx.discoveries.supersedeDecision;
      const decision = await method.call(ctx.discoveries, id, user.id, body.resolution);
      changed(decision.discoveryId, 'decisions');
      return { decision };
    });
  }

  app.get('/api/discoveries/:id/experiment-proposals', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    return { proposals: await ctx.discoveries.listExperimentProposals(id, user.id) };
  });

  app.post('/api/discoveries/:id/experiment-proposals', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = CreateDiscoveryExperimentProposalSchema.parse(req.body);
    const proposal = await ctx.discoveries.createExperimentProposal(id, user.id, body);
    changed(id, 'experiment-proposals');
    return reply.code(201).send({ proposal });
  });

  app.patch('/api/discovery-experiment-proposals/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = DiscoveryParams.parse(req.params);
    const body = UpdateDiscoveryExperimentProposalSchema.parse(req.body);
    const proposal = await ctx.discoveries.updateExperimentProposal(id, user.id, body);
    changed(proposal.discoveryId, 'experiment-proposals');
    return { proposal };
  });

  for (const action of ['accept', 'reject', 'complete', 'abandon'] as const) {
    app.post(`/api/discovery-experiment-proposals/:id/${action}`, async (req) => {
      const user = await requireUser(ctx, req);
      const { id } = DiscoveryParams.parse(req.params);
      const body = ResolveDiscoveryExperimentProposalSchema.parse(req.body);
      const method =
        action === 'accept'
          ? ctx.discoveries.acceptExperimentProposal
          : action === 'reject'
            ? ctx.discoveries.rejectExperimentProposal
            : action === 'complete'
              ? ctx.discoveries.completeExperimentProposal
              : ctx.discoveries.abandonExperimentProposal;
      const proposal = await method.call(ctx.discoveries, id, user.id, body.resolution);
      changed(proposal.discoveryId, 'experiment-proposals');
      return { proposal };
    });
  }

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
    changed(id, 'participants');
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
    changed(id, 'participants');
    return { ok: true };
  });
}
