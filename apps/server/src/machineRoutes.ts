import {
  DelegateMachineSchema,
  DiscoveryExperimentRunClaimSchema,
  DiscoveryExperimentRunCompleteSchema,
  DiscoveryExperimentRunStartSchema,
  MachineHeartbeatSchema,
  MachineRunClaimSchema,
  MachineRunReplySchema,
  MachineRunReportSchema,
  RegisterMachineSchema,
} from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireUser } from './auth/guard.js';
import { authorize } from './authz.js';
import type { AppContext } from './context.js';
import { projects, tasks as sessionRows } from './db/schema.js';

const Ws = z.object({ id: z.string().uuid() });

export function registerMachineRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { machines, db, audit, sessions } = ctx;

  app.get('/api/workspaces/:id/machines', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = Ws.parse(req.params);
    await authorize(db, id, user.id, 'task.view');
    return { machines: await machines.list(id, user.id) };
  });

  // A machine connector, with a `machine` API key: register (again on every start) and report in.
  app.post('/api/workspaces/:id/machines', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = Ws.parse(req.params);
    await authorize(db, id, user.id, 'task.join');
    const input = RegisterMachineSchema.parse(req.body);
    const registration = await machines.register({ workspaceId: id }, user.id, input);
    return {
      machine: registration.machine,
      runs: registration.connectorInstanceActive
        ? await machines.runs(registration.machine.id, input.connectorInstanceId ?? null)
        : [],
      experimentRuns: registration.connectorInstanceActive
        ? await ctx.discoveryExperiments.assignments(
            registration.machine.id,
            input.connectorInstanceId ?? null,
          )
        : [],
      connectorInstanceActive: registration.connectorInstanceActive,
    };
  });
  app.post('/api/machines/:id/heartbeat', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const input = MachineHeartbeatSchema.parse(req.body ?? {});
    const heartbeat = await machines.heartbeat(id, user.id, input);
    if (heartbeat.connectorInstanceActive)
      await ctx.discoveryExperiments.touch(
        heartbeat.machine.id,
        input.connectorInstanceId ?? null,
        input.activeExperimentRuns ?? [],
      );
    // What it should be running: open assignments and cancellation requests.
    return {
      machine: heartbeat.machine,
      runs: heartbeat.connectorInstanceActive
        ? await machines.runs(heartbeat.machine.id, input.connectorInstanceId ?? null)
        : [],
      experimentRuns: heartbeat.connectorInstanceActive
        ? await ctx.discoveryExperiments.assignments(
            heartbeat.machine.id,
            input.connectorInstanceId ?? null,
          )
        : [],
      connectorInstanceActive: heartbeat.connectorInstanceActive,
    };
  });

  app.post('/api/discovery-experiment-runs/:id/claim', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = DiscoveryExperimentRunClaimSchema.parse(req.body ?? {});
    return {
      run: await ctx.discoveryExperiments.claim(id, user.id, body.connectorInstanceId ?? null),
    };
  });

  app.post('/api/discovery-experiment-runs/:id/start', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = DiscoveryExperimentRunStartSchema.parse(req.body ?? {});
    return {
      run: await ctx.discoveryExperiments.start(id, user.id, body.connectorInstanceId ?? null),
    };
  });

  app.post('/api/discovery-experiment-runs/:id/complete', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = DiscoveryExperimentRunCompleteSchema.parse(req.body);
    const completed = await ctx.discoveryExperiments.complete(
      id,
      user.id,
      body.connectorInstanceId ?? null,
      {
        exitCode: body.exitCode,
        ...(body.error !== undefined ? { error: body.error } : {}),
        log: body.log,
        artifacts: body.artifacts,
      },
    );
    if (completed.changed) {
      ctx.hub.sendDiscovery(completed.run.discoveryId, {
        type: 'discovery.changed',
        discoveryId: completed.run.discoveryId,
        artifact: 'experiment-runs',
      });
      ctx.discoveryFileSync.schedule(completed.run.discoveryId);
    }
    return { run: completed.run };
  });

  app.post('/api/machine-runs/:id/claim', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = MachineRunClaimSchema.parse(req.body ?? {});
    return { run: await machines.claim(id, user.id, body.connectorInstanceId ?? null) };
  });

  app.post('/api/machine-runs/:id/report', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = MachineRunReportSchema.parse(req.body);
    const reported = await machines.reportRun(id, user.id, body.outcome, {
      ...(body.attempt !== undefined ? { attempt: body.attempt } : {}),
      ...(body.error !== undefined ? { error: body.error } : {}),
      ...(body.processId !== undefined ? { processId: body.processId } : {}),
      connectorInstanceId: body.connectorInstanceId ?? null,
    });
    const run = reported.run;
    if (reported.changed && body.outcome === 'started') await sessions.executionStarted(run.taskId);
    if (reported.changed && body.outcome === 'failed' && reported.agentUserId) {
      const [session] = await db
        .select({
          projectId: sessionRows.projectId,
          discoveryId: sessionRows.discoveryId,
          kind: sessionRows.kind,
        })
        .from(sessionRows)
        .where(eq(sessionRows.id, run.taskId));
      if (session?.kind === 'planning')
        await sessions.planningNotice({
          projectId: session.projectId,
          discoveryId: session.discoveryId,
          agentUserId: reported.agentUserId,
          body: `Kovan could not start this planning run: ${run.error ?? 'the machine could not start the work'}`,
        });
    }
    await sessions.announce(run.taskId);
    return { run };
  });

  // The connector posts the agent's reply when a mention-dispatched planning run finishes:
  // the reply joins the project conversation authored by the agent, and the run closes.
  // Agent-authored messages never retrigger mention dispatch — agents don't call agents.
  app.post('/api/machine-runs/:id/reply', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = MachineRunReplySchema.parse(req.body);
    const replied = await machines.replyToRun(id, user.id, body.connectorInstanceId ?? null);
    if (!replied) return { run: null, message: null };
    let message;
    if (replied.discoveryId) {
      message = await ctx.discoveries.postMessage(
        replied.discoveryId,
        replied.agentUserId,
        body.text,
        {
          skipAccessCheck: true,
        },
      );
      ctx.hub.sendDiscovery(replied.discoveryId, { type: 'discovery.message', message });
      ctx.discoveryFileSync.schedule(replied.discoveryId);
    } else {
      message = await ctx.projects.postMessage(replied.projectId, replied.agentUserId, body.text, {
        skipAccessCheck: true,
      });
      const [project] = await db
        .select({ workspaceId: projects.workspaceId })
        .from(projects)
        .where(eq(projects.id, replied.projectId));
      if (project)
        ctx.hub.sendProject(project.workspaceId, replied.projectId, {
          type: 'project.message',
          message,
        });
    }
    await sessions.announce(replied.run.taskId);
    return reply.code(201).send({ run: replied.run, message });
  });

  app.post('/api/tasks/:id/machine-delegate', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const input = DelegateMachineSchema.parse(req.body);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeTask(row, user.id, 'task.start');
    const delegated = await machines.delegate(id, user.id, input);
    await sessions.recordTaskDependencyOverride(row, user.id, delegated.overriddenDependencies);
    return { task: await sessions.announce(id) };
  });

  app.post('/api/tasks/:id/machine-retry', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeTask(row, user.id, 'task.start');
    await machines.retry(id, user.id);
    return { task: await sessions.announce(id) };
  });

  app.post('/api/tasks/:id/machine-reassign', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { machine } = z.object({ machine: z.string().uuid() }).parse(req.body);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeTask(row, user.id, 'task.start');
    await machines.reassign(id, user.id, machine);
    return { task: await sessions.announce(id) };
  });

  app.post('/api/tasks/:id/machine-cancel', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const row = await sessions.visible(id, user.id);
    await sessions.authorizeTask(row, user.id, 'task.join');
    await machines.cancel(id, user.id);
    return { task: await sessions.announce(id) };
  });

  app.put('/api/tasks/:id/checkout', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { path } = z.object({ path: z.string().min(1).max(500) }).parse(req.body);
    await sessions.visible(id, user.id);
    await machines.setCheckout(id, user.id, path);
    return { task: await sessions.announce(id) };
  });

  app.delete('/api/workspaces/:id/machines/:machineId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, machineId } = z
      .object({ id: z.string().uuid(), machineId: z.string().uuid() })
      .parse(req.params);
    await authorize(db, id, user.id, 'task.view');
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
