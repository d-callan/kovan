import {
  CreateProjectInviteSchema,
  CreateProjectSchema,
  CreateProjectTaskDraftsSchema,
  PostProjectMessageSchema,
  mentionedPeople,
  SaveProjectPlanSchema,
  redactText,
  taskDraftGraphProblem,
  UpdateProjectSchema,
  type ProjectInvite,
  type Session,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import { requireUser } from '../auth/guard.js';
import type { AppContext } from '../context.js';
import { badRequest } from '../errors.js';
import { t } from '../i18n/index.js';
import { actionMail } from '../mail.js';
import {
  aiAgents,
  machineRuns,
  sessionParticipants,
  taskDependencies,
  sessions as sessionRows,
  users,
} from '../db/schema.js';

const ProjectParams = z.object({ id: z.string().uuid() });
const WorkspaceParams = z.object({ id: z.string().uuid() });

/**
 * Mention dispatch. Teammates the author owns execute immediately; mentioning someone else's
 * teammate creates an approval request for its owner instead — execution is the owner
 * vouching their machine and their persona into the project, never silent.
 */
async function dispatchMentionedAgents(
  ctx: AppContext,
  projectId: string,
  author: { id: string; name: string },
  text: string,
  messageId: string,
): Promise<void> {
  try {
    const all = await ctx.projects.workspaceAgents(projectId, author.id);
    const mentioned = mentionedPeople(text, all);
    const own = mentioned.filter((a) => a.ownerId === author.id);
    const foreign = mentioned.filter((a) => a.ownerId !== author.id);
    for (const agent of own) await dispatchOne(ctx, projectId, author, agent, text);
    if (foreign.length > 0) {
      await ctx.projects.requestAgents(projectId, messageId, author.id, foreign);
      const access = await ctx.projects.require(projectId, author.id);
      ctx.hub.sendProject(access.project.workspaceId, projectId, {
        type: 'project.agent-request',
        projectId,
      });
    }
  } catch (error) {
    console.error(`mention dispatch: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** One teammate planning execution: the continuous session plus a machine run with context. */
async function dispatchOne(
  ctx: AppContext,
  projectId: string,
  sponsor: { id: string; name: string },
  agent: { id: string; name: string; instructions: string },
  text: string,
): Promise<void> {
  try {
    const sessionId = await ctx.projects.planningSession(projectId, sponsor.id, agent);
    // The persona has a durable lane of its continuous planning session. Today's connector
    // may still execute in the host's lane, but when it streams the persona's lane this is
    // what authorizes that machine — and it makes the planning presence visible as itself.
    await ctx.db
      .insert(sessionParticipants)
      .values({ sessionId, userId: agent.id, mode: 'join', hostId: sponsor.id })
      .onConflictDoUpdate({
        target: [sessionParticipants.sessionId, sessionParticipants.userId],
        set: { mode: 'join', hostId: sponsor.id, leftAt: null },
      });
    const access = await ctx.projects.require(projectId, sponsor.id);
    const machineId = await ctx.machines.choose(access.project.workspaceId, sponsor.id, 'auto');
    const context = await ctx.projects.planningContext(projectId);
    const persona = agent.instructions ? `\n\n## Your role\n\n${agent.instructions}` : '';
    const instructions = [
      `You are ${agent.name}, an AI teammate in the project "${access.project.name}", planning — not implementing. ${sponsor.name} called you into the project conversation.${persona}`,
      context,
      `## What ${sponsor.name} said to you\n\n${text}`,
      'Respond with your analysis, critique, or proposal as your working output. Be concrete: refer to the plan and the conversation. Do not write code or change files — this is planning work; the repository is context, not a work target.',
    ]
      .filter(Boolean)
      .join('\n\n---\n\n');
    // The execution lease allows one OPEN run per session. An open run means the agent's
    // lane is already at work: the mention joins it as refreshed instructions for the same
    // execution. No open run means a new execution with its own attribution, reply and
    // lifecycle — history stays intact.
    const [open] = await ctx.db
      .select()
      .from(machineRuns)
      .where(
        and(
          eq(machineRuns.sessionId, sessionId),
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
        .values({ sessionId, machineId, instructions, agentUserId: agent.id });
    }
  } catch (error) {
    // A missing/busy machine or any dispatch failure must not eat the conversation message
    // itself; the mention simply doesn't execute this time.
    console.error(
      `planning mention dispatch for ${agent.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, mailer, audit } = ctx;

  app.get('/api/orgs/:id/projects', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = WorkspaceParams.parse(req.params);
    return { projects: await ctx.projects.listOrg(id, user.id) };
  });

  app.get('/api/workspaces/:id/projects', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = WorkspaceParams.parse(req.params);
    return { projects: await ctx.projects.list(id, user.id) };
  });

  app.post('/api/workspaces/:id/projects', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = WorkspaceParams.parse(req.params);
    const body = CreateProjectSchema.parse(req.body);
    const project = await ctx.projects.create(id, user.id, body);
    await audit.record({
      orgId: project.orgId,
      workspaceId: project.workspaceId,
      actor: user,
      action: 'project.created',
      target: project.name,
      req,
    });
    return reply.code(201).send({ project });
  });

  app.get('/api/projects/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    return { project: await ctx.projects.get(id, user.id) };
  });

  // The project home in one call: what it is, who's in it, its sessions and what's happened.
  app.get('/api/projects/:id/home', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    const [project, participants, sessionList, activity, messages, plan, graduation] =
      await Promise.all([
        ctx.projects.get(id, user.id),
        ctx.projects.participants(id, user.id),
        ctx.sessions.listProject(id, user.id),
        ctx.sessions.listProjectActivity(id, user.id),
        ctx.projects.listMessages(id, user.id, 100),
        ctx.projects.getPlan(id, user.id),
        ctx.projects.graduation(id, user.id),
      ]);
    return { project, participants, sessions: sessionList, activity, messages, plan, graduation };
  });

  // Graduation: owner-participants approve the plan; unanimity flips the project to implementation.
  app.get('/api/projects/:id/graduation', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    return { graduation: await ctx.projects.graduation(id, user.id) };
  });

  app.post('/api/projects/:id/graduation-approval', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    const graduated = await ctx.projects.approveGraduation(id, user.id);
    const access = await ctx.projects.require(id, user.id);
    ctx.hub.sendProject(access.project.workspaceId, id, {
      type: 'project.graduation',
      projectId: id,
    });
    if (graduated) {
      await ctx.audit.record({
        orgId: access.project.orgId,
        workspaceId: access.project.workspaceId,
        actor: user,
        action: 'project.graduated',
        target: access.project.name,
        req,
      });
    }
    return { graduation: await ctx.projects.graduation(id, user.id), graduated };
  });

  app.delete('/api/projects/:id/graduation-approval', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    await ctx.projects.rescindGraduation(id, user.id);
    const access = await ctx.projects.require(id, user.id);
    ctx.hub.sendProject(access.project.workspaceId, id, {
      type: 'project.graduation',
      projectId: id,
    });
    return { graduation: await ctx.projects.graduation(id, user.id) };
  });

  app.post('/api/projects/:id/return-to-planning', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    await ctx.projects.returnToPlanning(id, user.id);
    const access = await ctx.projects.require(id, user.id);
    ctx.hub.sendProject(access.project.workspaceId, id, {
      type: 'project.graduation',
      projectId: id,
    });
    return { project: await ctx.projects.get(id, user.id) };
  });

  // The project's living plan document: read by everyone with access, written revision by revision.
  app.get('/api/projects/:id/plan', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    return { plan: await ctx.projects.getPlan(id, user.id) };
  });

  app.put('/api/projects/:id/plan', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    const body = SaveProjectPlanSchema.parse(req.body);
    const plan = await ctx.projects.savePlan(id, user.id, body.baseRevision, body.body);
    const access = await ctx.projects.require(id, user.id);
    ctx.hub.sendProject(access.project.workspaceId, id, {
      type: 'project.plan',
      projectId: id,
      revision: plan.revision,
    });
    return { plan };
  });

  /**
   * Decomposition creates draft tasks in one explicit batch. Drafts are proposals: no lane,
   * machine, checkout, or machine run exists until a person makes one ready, picks it up,
   * or delegates it.
   */
  app.post('/api/projects/:id/task-drafts', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    const body = CreateProjectTaskDraftsSchema.parse(req.body);
    return ctx.idempotency.run(req, reply, `user:${user.id}`, async () => {
      const access = await ctx.projects.require(id, user.id);
      const graphProblem = taskDraftGraphProblem(body.tasks);
      if (graphProblem) throw badRequest(graphProblem);
      for (const ownerId of new Set(body.tasks.map((task) => task.ownerId).filter(Boolean)))
        await ctx.sessions.requireTaskOwnerEligible(id, ownerId);
      // Draft rows and their intra-batch dependency edges commit as one batch. Announcements
      // happen only after the commit, so nobody can observe a batch that later rolls back.
      const rows = await ctx.db.transaction(async (tx) => {
        const inserted: (typeof sessionRows)['$inferSelect'][] = [];
        for (const task of body.tasks) {
          const [row] = await tx
            .insert(sessionRows)
            .values({
              workspaceId: access.project.workspaceId,
              projectId: id,
              title: task.title,
              detail: redactText(task.detail),
              ownerId: task.ownerId,
              branch: null,
              taskState: 'draft',
              createdBy: user.id,
            })
            .returning();
          inserted.push(row!);
        }
        const dependencies = body.tasks.flatMap((task, index) =>
          task.after.map((dependency) => ({
            taskId: inserted[index]!.id,
            dependsOnTaskId: inserted[dependency]!.id,
          })),
        );
        if (dependencies.length > 0) await tx.insert(taskDependencies).values(dependencies);
        return inserted;
      });
      const sessionsOut: Session[] = [];
      for (const row of rows) {
        sessionsOut.push(await ctx.sessions.announce(row.id));
        ctx.sessions.events.session(row.id, 'session.started', { startedBy: user.name });
      }
      await audit.record({
        orgId: access.project.orgId,
        workspaceId: access.project.workspaceId,
        actor: user,
        action: 'project.tasks_drafted',
        target: access.project.name,
        meta: { count: rows.length },
        req,
      });
      ctx.hub.sendProject(access.project.workspaceId, id, { type: 'project.tasks', projectId: id });
      void reply.code(201);
      return { sessions: sessionsOut };
    });
  });

  // The project's durable conversation: everyone with project access reads and speaks.
  app.get('/api/projects/:id/messages', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    return { messages: await ctx.projects.listMessages(id, user.id) };
  });

  app.post('/api/projects/:id/messages', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    const body = PostProjectMessageSchema.parse(req.body);
    const message = await ctx.projects.postMessage(id, user.id, body.body);
    const access = await ctx.projects.require(id, user.id);
    // Project-filtered workspace fanout: exactly the people who may see this project.
    ctx.hub.sendProject(access.project.workspaceId, id, { type: 'project.message', message });
    void dispatchMentionedAgents(ctx, id, { id: user.id, name: user.name }, body.body, message.id);
    return reply.code(201).send({ message });
  });

  app.get('/api/projects/:id/agent-requests', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    return { requests: await ctx.projects.agentRequests(id, user.id) };
  });

  // The owner answers. Approval dispatches exactly as if they had mentioned their own
  // teammate: their machines, their persona, the original mention as the call.
  app.post('/api/agent-requests/:id/answer', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    const approved = await ctx.projects.answerAgentRequest(id, user.id, approve);
    if (approved) {
      const [agentRow] = await ctx.db
        .select({ name: users.name, instructions: aiAgents.instructions })
        .from(aiAgents)
        .innerJoin(users, eq(users.id, aiAgents.userId))
        .where(eq(aiAgents.userId, approved.agentUserId));
      if (agentRow)
        await dispatchOne(
          ctx,
          approved.projectId,
          { id: user.id, name: approved.requesterName },
          { id: approved.agentUserId, name: agentRow.name, instructions: agentRow.instructions },
          approved.mentionText,
        );
      const access = await ctx.projects.require(approved.projectId, user.id).catch(() => null);
      if (access)
        ctx.hub.sendProject(access.project.workspaceId, approved.projectId, {
          type: 'project.agent-request',
          projectId: approved.projectId,
        });
    }
    return { ok: true };
  });

  app.patch('/api/projects/:id', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    const body = UpdateProjectSchema.parse(req.body);
    const project = await ctx.projects.update(id, user.id, body);
    await audit.record({
      orgId: project.orgId,
      workspaceId: project.workspaceId,
      actor: user,
      action: 'project.updated',
      target: project.name,
      meta: { fields: Object.keys(body).join(', ') },
      req,
    });
    return { project };
  });

  app.get('/api/projects/:id/participants', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    return { participants: await ctx.projects.participants(id, user.id) };
  });

  app.delete('/api/projects/:id/participants/:userId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, userId } = z
      .object({ id: z.string().uuid(), userId: z.string().uuid() })
      .parse(req.params);
    const before = await ctx.projects.require(id, user.id);
    await ctx.projects.removeParticipant(id, user.id, userId);
    if (!(await ctx.sessions.projectAccess(id, userId))) {
      await ctx.sessions.projectAccessRemoved(id, userId);
      const linked = await ctx.db
        .select({ id: sessionRows.id })
        .from(sessionRows)
        .where(eq(sessionRows.projectId, id));
      for (const session of linked) ctx.hub.dropSession(userId, session.id);
    }
    await audit.record({
      orgId: before.project.orgId,
      workspaceId: before.project.workspaceId,
      actor: user,
      action: userId === user.id ? 'project.participant_left' : 'project.participant_removed',
      target: userId,
      req,
    });
    return { ok: true };
  });

  app.get('/api/projects/:id/invites', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    return { invites: await ctx.projects.invites(id, user.id) };
  });

  app.post('/api/projects/:id/invites', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = ProjectParams.parse(req.params);
    const body = CreateProjectInviteSchema.parse(req.body);
    const { invite, token } = await ctx.projects.invite(id, user.id, body);
    const link = `${config.PUBLIC_URL}/join/?kind=project&t=${token}`;
    const access = await ctx.projects.require(id, user.id);
    if (body.email) {
      const values = { name: user.name, project: access.project.name };
      await mailer.send(
        actionMail(
          body.email,
          t('{name} invited you to collaborate on {project} in Kovan', values),
          t(
            '{name} invited you to collaborate on the {project} project in Kovan. This invitation is only for that project; it does not make you a full member of the organization.',
            values,
          ),
          t('See the project invitation'),
          link,
          t,
        ),
      );
    }
    await audit.record({
      orgId: access.project.orgId,
      workspaceId: access.project.workspaceId,
      actor: user,
      action: 'project.invite_created',
      target: body.email ?? `@${body.githubLogin}`,
      req,
    });
    const shaped: ProjectInvite = {
      id: invite.id,
      projectId: invite.projectId,
      githubLogin: invite.githubLogin,
      email: invite.email,
      invitedBy: invite.invitedBy,
      createdAt: invite.createdAt.toISOString(),
      expiresAt: invite.expiresAt.toISOString(),
      link,
    };
    return reply.code(201).send({ invite: shaped });
  });

  app.delete('/api/projects/:id/invites/:inviteId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, inviteId } = z
      .object({ id: z.string().uuid(), inviteId: z.string().uuid() })
      .parse(req.params);
    const before = await ctx.projects.require(id, user.id);
    const revoked = await ctx.projects.revokeInvite(id, inviteId, user.id);
    await audit.record({
      orgId: before.project.orgId,
      workspaceId: before.project.workspaceId,
      actor: user,
      action: 'project.invite_revoked',
      target: revoked.email ?? `@${revoked.githubLogin}`,
      req,
    });
    return { ok: true };
  });

  app.get('/api/project-invites/lookup', async (req) => {
    const { t: token = '' } = req.query as { t?: string };
    return await ctx.projects.inviteLookup(token);
  });

  app.post('/api/project-invites/accept', async (req) => {
    const user = await requireUser(ctx, req);
    const { token } = z.object({ token: z.string().min(10).max(200) }).parse(req.body);
    const accepted = await ctx.projects.acceptInvite(token, user.id);
    const project = await ctx.projects.require(accepted.projectId, user.id);
    await audit.record({
      orgId: project.project.orgId,
      workspaceId: project.project.workspaceId,
      actor: user,
      action: 'project.invite_accepted',
      target: project.project.name,
      req,
    });
    return accepted;
  });
}
