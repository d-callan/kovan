import {
  DelegateMachineSchema,
  MachineHeartbeatSchema,
  RegisterMachineSchema,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireUser } from './auth/guard.js';
import { authorize } from './authz.js';
import type { AppContext } from './context.js';
import { projects, sessions as sessionRows } from './db/schema.js';

const Ws = z.object({ id: z.string().uuid() });

export function registerMachineRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { machines, db, audit, sessions } = ctx;

  app.get('/api/workspaces/:id/machines', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = Ws.parse(req.params);
    await authorize(db, id, user.id, 'session.view');
    return { machines: await machines.list(id, user.id) };
  });

  // A machine connector, with a `machine` API key: register (again on every start) and report in.
  app.post('/api/workspaces/:id/machines', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = Ws.parse(req.params);
    await authorize(db, id, user.id, 'session.join');
    const machine = await machines.register(
      { workspaceId: id },
      user.id,
      RegisterMachineSchema.parse(req.body),
    );
    return { machine, runs: await machines.runs(machine.id) };
  });
  app.post('/api/machines/:id/heartbeat', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const machine = await machines.heartbeat(
      id,
      user.id,
      MachineHeartbeatSchema.parse(req.body ?? {}),
    );
    // What it should be running: open assignments and cancellation requests.
    return { machine, runs: await machines.runs(machine.id) };
  });
  app.post('/api/machine-runs/:id/claim', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return { run: await machines.claim(id, user.id) };
  });

  app.post('/api/machine-runs/:id/report', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        outcome: z.enum(['started', 'failed', 'cancelled']),
        error: z.string().max(1000).optional(),
        processId: z.string().max(200).nullable().optional(),
      })
      .parse(req.body);
    const reported = await machines.reportRun(id, user.id, body.outcome, {
      ...(body.error !== undefined ? { error: body.error } : {}),
      ...(body.processId !== undefined ? { processId: body.processId } : {}),
    });
    const run = reported.run;
    if (reported.changed && body.outcome === 'started')
      await sessions.executionStarted(run.sessionId);
    if (reported.changed && body.outcome === 'failed' && reported.agentUserId) {
      const [session] = await db
        .select({ projectId: sessionRows.projectId, kind: sessionRows.kind })
        .from(sessionRows)
        .where(eq(sessionRows.id, run.sessionId));
      if (session?.kind === 'planning')
        await sessions.planningNotice({
          projectId: session.projectId,
          agentUserId: reported.agentUserId,
          body: `Kovan could not start this planning run: ${run.error ?? 'the machine could not start the work'}`,
        });
    }
    await sessions.announce(run.sessionId);
    return { run };
  });

  // The connector posts the agent's reply when a mention-dispatched planning run finishes:
  // the reply joins the project conversation authored by the agent, and the run closes.
  // Agent-authored messages never retrigger mention dispatch — agents don't call agents.
  app.post('/api/machine-runs/:id/reply', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z.object({ text: z.string().trim().min(1).max(20000) }).parse(req.body);
    const replied = await machines.replyToRun(id, user.id);
    if (!replied) return { run: null, message: null };
    const message = await ctx.projects.postMessage(
      replied.projectId,
      replied.agentUserId,
      body.text,
      { skipAccessCheck: true },
    );
    const [project] = await db
      .select({ workspaceId: projects.workspaceId })
      .from(projects)
      .where(eq(projects.id, replied.projectId));
    if (project)
      ctx.hub.sendProject(project.workspaceId, replied.projectId, {
        type: 'project.message',
        message,
      });
    await sessions.announce(replied.run.sessionId);
    return reply.code(201).send({ run: replied.run, message });
  });

  app.post('/api/sessions/:id/machine-delegate', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const input = DelegateMachineSchema.parse(req.body);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeSession(row, user.id, 'session.start');
    const delegated = await machines.delegate(id, user.id, input);
    await sessions.recordTaskDependencyOverride(row, user.id, delegated.overriddenDependencies);
    return { session: await sessions.announce(id) };
  });

  app.post('/api/sessions/:id/machine-retry', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeSession(row, user.id, 'session.start');
    await machines.retry(id, user.id);
    return { session: await sessions.announce(id) };
  });

  app.post('/api/sessions/:id/machine-reassign', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { machine } = z.object({ machine: z.string().uuid() }).parse(req.body);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeSession(row, user.id, 'session.start');
    await machines.reassign(id, user.id, machine);
    return { session: await sessions.announce(id) };
  });

  app.post('/api/sessions/:id/machine-cancel', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeSession(row, user.id, 'session.join');
    await machines.cancel(id, user.id);
    return { session: await sessions.announce(id) };
  });

  app.put('/api/sessions/:id/checkout', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { path } = z.object({ path: z.string().min(1).max(500) }).parse(req.body);
    await sessions.visible(id, user.id);
    await machines.setCheckout(id, user.id, path);
    return { session: await sessions.announce(id) };
  });

  app.delete('/api/workspaces/:id/machines/:machineId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, machineId } = z
      .object({ id: z.string().uuid(), machineId: z.string().uuid() })
      .parse(req.params);
    await authorize(db, id, user.id, 'session.view');
    const gone = await machines.remove({ workspaceId: id }, machineId, user.id);
    await audit.record({
      workspaceId: id,
      actor: user,
      action: 'machine.removed',
      target: gone.name,
      req,
    });
    return { ok: true };
  });
}
