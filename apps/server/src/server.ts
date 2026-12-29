import { API_KEY_PREFIX, ApiKeys } from './apikeys.js';
import { WorkspaceEvents } from './events/service.js';
import { Machines } from './machines.js';
import { Idempotency } from './idempotency.js';
import { githubProvider, googleProvider } from './auth/providers.js';
import { authenticate } from './auth/sessions.js';
import { buildApp } from './app.js';
import { AuditLog } from './audit.js';
import type { Config } from './config.js';
import type { AppContext } from './context.js';
import { Encryptor } from './crypto.js';
import { createDb, runMigrations } from './db/client.js';
import { OutboxMailer, SmtpMailer, type Mailer } from './mail.js';
import { DeskService } from './desk/service.js';
import { pushSenders } from './push/senders.js';
import { PushService } from './push/service.js';
import { Hub } from './realtime/hub.js';
import { CollabService } from './collab/service.js';
import { FlowService } from './sessions/flow.js';
import { SubagentService } from './sessions/subagents.js';
import { AgentService } from './agents/service.js';
import { TaskService } from './sessions/service.js';
import { AppleSignIn } from './auth/apple.js';
import { Projects } from './projects/service.js';
import { Organizations } from './organizations/service.js';
import { Discoveries } from './discoveries/service.js';
import { DiscoveryFileSync } from './discoveries/fileSync.js';
import { DiscoveryExperiments } from './discoveries/experiments.js';
import { eq } from 'drizzle-orm';
import { projects as projectRows } from './db/schema.js';

export interface StartOptions {
  mailer?: Mailer;
  providers?: AppContext['providers'];
  logger?: boolean;
}

/** Wires config into a running context: database, migrations, mail, providers and the hub. */
export async function createContext(config: Config, options: StartOptions = {}) {
  const { db, sql } = createDb(config.DATABASE_URL);
  await runMigrations(db, sql);
  if (!config.ENCRYPTION_KEYS && config.NODE_ENV === 'development')
    console.warn(
      'ENCRYPTION_KEYS is not set: using a throwaway key. Stored transcripts and tokens become unreadable after a restart. See .env.example.',
    );
  const enc = config.ENCRYPTION_KEYS
    ? new Encryptor(config.ENCRYPTION_KEYS)
    : Encryptor.ephemeral();
  const mailer =
    options.mailer ??
    (config.SMTP_URL
      ? new SmtpMailer(config.SMTP_URL, config.MAIL_FROM)
      : new OutboxMailer(options.logger ? console.log : undefined));
  const providers: AppContext['providers'] = options.providers ?? {
    ...(config.githubEnabled
      ? { github: githubProvider(config.GITHUB_CLIENT_ID, config.GITHUB_CLIENT_SECRET) }
      : {}),
    ...(config.googleEnabled
      ? { google: googleProvider(config.GOOGLE_CLIENT_ID, config.GOOGLE_CLIENT_SECRET) }
      : {}),
  };
  const apiKeys = new ApiKeys(db);
  const discoveries = new Discoveries(db);
  const discoveryFileSync = new DiscoveryFileSync(db, enc, config, (m) => console.warn(m));
  const sessionAccess: { current: TaskService | null } = { current: null };
  const hub = new Hub({
    // People sign in; a machine (agentd) connects with its `machine` API key.
    authenticate: async (token) => {
      if (!token.startsWith(API_KEY_PREFIX)) return authenticate(db, token);
      const key = await apiKeys.authenticate(token);
      return key?.scopes.includes('machine') ? key.user : null;
    },
    workspaceAccess: async (workspaceId, userId) => {
      if (!sessionAccess.current) return null;
      try {
        return await sessionAccess.current.workspaceAccess(workspaceId, userId);
      } catch {
        return null;
      }
    },
    projectAccess: async (projectId, userId) =>
      sessionAccess.current ? sessionAccess.current.projectAccess(projectId, userId) : false,
    discoveryAccess: async (discoveryId, userId) =>
      (await discoveries.access(discoveryId, userId)) !== null,
    log: (message) => console.warn(message),
  });
  const sessions = new TaskService(db, enc, hub, (m) => console.warn(m));
  sessionAccess.current = sessions;
  const flow = new FlowService(db, enc, hub, sessions);
  const agents = new AgentService(db, enc, hub, sessions);
  const subagents = new SubagentService(db, hub, sessions);
  const desk = new DeskService(db, hub, sessions);
  const senders = pushSenders(config, (m) => console.warn(m));
  const push = new PushService(
    db,
    hub,
    senders,
    (id) => sessions.nameOf(id),
    (m) => console.warn(m),
  );
  sessions.push = push;
  flow.push = push;
  agents.push = push;
  const audit = new AuditLog(db, (m) => console.warn(m));
  const auditSweep = setInterval(() => void audit.sweep().catch(() => {}), 86_400_000);
  auditSweep.unref();
  void audit.sweep().catch(() => {});
  const events = new WorkspaceEvents(db, enc, config.KOVAN_WEBHOOK_ALLOW, undefined, (m) =>
    console.warn(m),
  );
  sessions.events = events;
  events.start();
  const eventSweep = setInterval(() => void events.sweep().catch(() => {}), 6 * 3_600_000);
  eventSweep.unref();
  const machines = new Machines(db);
  const discoveryExperiments = new DiscoveryExperiments(db, discoveries, machines);
  const projects = new Projects(db);
  sessions.planningNotice = async ({ projectId, discoveryId, agentUserId, body }) => {
    if (discoveryId) {
      const message = await discoveries.postMessage(discoveryId, agentUserId, body, {
        skipAccessCheck: true,
      });
      hub.sendDiscovery(discoveryId, { type: 'discovery.message', message });
      discoveryFileSync.schedule(discoveryId);
      return;
    }
    const message = await projects.postMessage(projectId, agentUserId, body, {
      skipAccessCheck: true,
    });
    const [project] = await db
      .select({ workspaceId: projectRows.workspaceId })
      .from(projectRows)
      .where(eq(projectRows.id, projectId));
    if (project)
      hub.sendProject(project.workspaceId, projectId, { type: 'project.message', message });
  };
  const sweepMachineLeases = async () => {
    try {
      for (const experiment of await discoveryExperiments.expireStaleRuns()) {
        hub.sendDiscovery(experiment.discoveryId, {
          type: 'discovery.changed',
          discoveryId: experiment.discoveryId,
          artifact: 'experiment-runs',
        });
        discoveryFileSync.schedule(experiment.discoveryId);
      }
      for (const run of await machines.expireStaleRuns()) {
        if (!run.cancellationRequestedAt && run.agentUserId) {
          const session = await sessions.row(run.taskId);
          if (session.kind === 'planning')
            await sessions.planningNotice({
              projectId: session.projectId,
              discoveryId: session.discoveryId,
              agentUserId: run.agentUserId,
              body: `Kovan lost contact with the machine during this planning run: ${run.error ?? 'the machine stopped reporting'}`,
            });
        }
        await sessions.announce(run.taskId);
      }
    } catch (error) {
      console.warn('Machine lease sweep:', error);
    }
  };
  const machineLeaseSweep = setInterval(() => void sweepMachineLeases(), 30_000);
  machineLeaseSweep.unref();
  void sweepMachineLeases();
  const organizations = new Organizations(db);
  const idempotency = new Idempotency(db);
  const idempotencySweep = setInterval(() => void idempotency.sweep().catch(() => {}), 3_600_000);
  idempotencySweep.unref();
  hub.attachTasks({
    snapshot: (...a) => sessions.snapshot(...a),
    laneEvents: (...a) => sessions.laneEvents(...a),
    answer: (...a) => sessions.answer(...a),
    steer: (...a) => flow.steer(...a),
  });
  sessions.start();
  const collab = new CollabService(db, hub, sessions);
  collab.push = push;
  const ctx: AppContext = {
    config,
    db,
    enc,
    mailer,
    providers,
    hub,
    sessions,
    agents,
    collab,
    flow,
    subagents,
    desk,
    push,
    audit,
    idempotency,
    apiKeys,
    apple: new AppleSignIn(config),
    events,
    machines,
    projects,
    organizations,
    discoveries,
    discoveryFileSync,
    discoveryExperiments,
  };
  const app = await buildApp(ctx, { logger: options.logger ?? false });
  discoveryFileSync.start();
  const close = async () => {
    await discoveryFileSync.close();
    desk.close();
    senders.apns?.close();
    clearInterval(auditSweep);
    clearInterval(idempotencySweep);
    clearInterval(eventSweep);
    clearInterval(machineLeaseSweep);
    events.close();
    await sessions.close();
    hub.close();
    await app.close();
    await sql.end({ timeout: 5 });
  };
  return { ctx, app, close };
}
