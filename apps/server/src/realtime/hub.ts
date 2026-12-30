import {
  ClientMessageSchema,
  type LaneEvent,
  type PresenceEntry,
  type ServerMessage,
} from '@kovan/shared';
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { toUser, type UserRow } from '../users.js';

const HEARTBEAT_MS = 20_000;
const HELLO_TIMEOUT_MS = 10_000;
/** Messages one socket may send per window: far above live typing and lane batches. */
export const MESSAGE_LIMIT = 2_000;
const MESSAGE_WINDOW_MS = 10_000;

/** How much of each workspace's changes is kept for apps that reconnect. */
const JOURNAL_MAX = 500;
const JOURNAL_MS = 15 * 60_000;
/** Who is online is sent whole on every change: nothing to replay. */
const NOT_JOURNALED = new Set<ServerMessage['type']>(['presence']);

interface Journal {
  seq: number;
  items: { seq: number; at: number; text: string; projectId: string | null }[];
}

type JournalSnapshot = {
  seq: number;
  items: Journal['items'];
};

/** Close codes the desktop app understands. */
export const CLOSE = { unauthorized: 4401, badMessage: 4400, timeout: 4408, flood: 4429 } as const;

interface Connection {
  socket: WebSocket;
  user: UserRow | null;
  machineId: string;
  /** Phones get everything a machine gets, but run no agents and show no presence. */
  client: 'desktop' | 'mobile';
  subscriptions: Set<string>;
  /** Versioned so an unsubscribe/resubscribe can invalidate a catch-up still waiting in line. */
  subscriptionVersions: Map<string, number>;
  /** Tasks followed live, with the workspace each belongs to. */
  sessions: Map<string, string>;
  status: 'active' | 'idle';
  /** The workspace this machine has open. */
  openWorkspace: string | null;
  alive: boolean;
}

export interface HubDeps {
  authenticate(token: string): Promise<UserRow | null>;
  /** The caller's visibility in a workspace, or null when it is hidden. */
  workspaceAccess(workspaceId: string, userId: string): Promise<{ legacy: boolean } | null>;
  /** Whether the caller may see artifacts linked to one project, read fresh each time. */
  projectAccess(projectId: string, userId: string): Promise<boolean>;
  /** Whether the caller may see one organization-scoped experiment, read fresh each time. */
  experimentAccess(experimentId: string, userId: string): Promise<boolean>;
  log?: (message: string) => void;
}

/** Task messages are handled by the session service; the hub only routes them. */
export interface TaskHandler {
  snapshot(
    taskId: string,
    userId: string,
    subscribe: (message: ServerMessage, workspaceId: string) => void,
  ): Promise<void>;
  laneEvents(
    taskId: string,
    userId: string,
    events: LaneEvent[],
    touched: string[],
    agentId?: string,
  ): Promise<void>;
  answer(
    taskId: string,
    userId: string,
    laneUserId: string,
    requestId: string,
    approved: boolean,
  ): Promise<unknown>;
  steer(
    taskId: string,
    fromUserId: string,
    laneUserId: string,
    id: string,
    text: string,
  ): Promise<void>;
}

/** Errors with an HTTP-like code become `error` messages the app can show. */
function errorCode(error: unknown): { code: string; message: string } | null {
  const e = error as { code?: unknown; message?: unknown; status?: unknown };
  return typeof e.status === 'number' && typeof e.code === 'string' && typeof e.message === 'string'
    ? { code: e.code, message: e.message }
    : null;
}

/**
 * Live coordination for one server process: who is connected, which workspaces they watch, and
 * presence per workspace. Membership is checked against the database on every subscribe.
 */
export class Hub {
  private readonly connections = new Set<Connection>();
  private readonly heartbeat: NodeJS.Timeout;
  /** This process: a reconnecting app with another epoch missed everything, and resyncs. */
  readonly epoch = randomUUID();
  private readonly journals = new Map<string, Journal>();
  /** Access checks are asynchronous; jobs per workspace stay serial so events keep emission order. */
  private readonly fanoutQueues = new Map<string, Promise<void>>();
  private sessionHandler: TaskHandler | null = null;

  constructor(private readonly deps: HubDeps) {
    this.heartbeat = setInterval(() => this.sweep(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  attachTasks(handler: TaskHandler): void {
    this.sessionHandler = handler;
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const conn of this.connections) conn.socket.terminate();
    this.connections.clear();
  }

  handle(socket: WebSocket): void {
    const conn: Connection = {
      socket,
      user: null,
      machineId: '',
      client: 'desktop',
      subscriptions: new Set(),
      subscriptionVersions: new Map(),
      sessions: new Map(),
      status: 'active',
      openWorkspace: null,
      alive: true,
    };
    this.connections.add(conn);
    const helloTimer = setTimeout(() => {
      if (!conn.user) socket.close(CLOSE.timeout, 'No hello');
    }, HELLO_TIMEOUT_MS);

    // A socket that floods is cut off: no honest app sends this much.
    let windowStart = Date.now();
    let inWindow = 0;
    socket.on('pong', () => (conn.alive = true));
    socket.on('message', (raw) => {
      const now = Date.now();
      if (now - windowStart > MESSAGE_WINDOW_MS) {
        windowStart = now;
        inWindow = 0;
      }
      if (++inWindow > MESSAGE_LIMIT) {
        socket.close(CLOSE.flood, 'Too many messages');
        return;
      }
      void this.onMessage(conn, raw.toString()).catch((error: unknown) => {
        const known = errorCode(error);
        if (known) {
          this.send(conn, { type: 'error', ...known });
          return;
        }
        this.deps.log?.(`hub: ${error instanceof Error ? error.message : String(error)}`);
        this.send(conn, { type: 'error', code: 'internal', message: 'Something went wrong' });
      });
    });
    socket.on('close', () => {
      clearTimeout(helloTimer);
      this.connections.delete(conn);
      for (const workspaceId of conn.subscriptions) this.broadcastPresence(workspaceId);
    });
  }

  private async onMessage(conn: Connection, raw: string): Promise<void> {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      conn.socket.close(CLOSE.badMessage, 'Bad JSON');
      return;
    }
    const parsed = ClientMessageSchema.safeParse(data);
    if (!parsed.success) {
      this.send(conn, { type: 'error', code: 'bad_message', message: 'Unknown message' });
      return;
    }
    const message = parsed.data;

    if (message.type === 'hello') {
      const user = await this.deps.authenticate(message.token);
      if (!user) {
        conn.socket.close(CLOSE.unauthorized, 'Sign in again');
        return;
      }
      conn.user = user;
      conn.machineId = message.machineId;
      conn.client = message.client;
      this.send(conn, { type: 'welcome', user: toUser(user) });
      return;
    }
    if (!conn.user) {
      conn.socket.close(CLOSE.unauthorized, 'Say hello first');
      return;
    }

    switch (message.type) {
      case 'ping':
        this.send(conn, { type: 'pong' });
        return;
      case 'subscribe': {
        const access = await this.workspaceVisibility(message.workspaceId, conn.user.id);
        if (!access) {
          this.send(conn, { type: 'error', code: 'not_found', message: 'Workspace not found' });
          return;
        }
        const version = (conn.subscriptionVersions.get(message.workspaceId) ?? 0) + 1;
        conn.subscriptionVersions.set(message.workspaceId, version);
        const journal = this.journals.get(message.workspaceId);
        const snapshot: JournalSnapshot = {
          seq: journal?.seq ?? 0,
          items: [...(journal?.items ?? [])],
        };
        await this.enqueueFanout(message.workspaceId, async () => {
          await this.catchUp(conn, message.workspaceId, message.since, snapshot);
          // Live fanout jobs before this point are already represented in the journal snapshot;
          // jobs after it see the subscription and cannot duplicate or overtake the replay.
          const current = conn.user
            ? await this.workspaceVisibility(message.workspaceId, conn.user.id)
            : null;
          if (current && conn.subscriptionVersions.get(message.workspaceId) === version)
            conn.subscriptions.add(message.workspaceId);
        });
        if (conn.subscriptions.has(message.workspaceId))
          this.broadcastPresence(message.workspaceId);
        return;
      }
      case 'unsubscribe':
        conn.subscriptionVersions.set(
          message.workspaceId,
          (conn.subscriptionVersions.get(message.workspaceId) ?? 0) + 1,
        );
        if (conn.subscriptions.delete(message.workspaceId))
          this.broadcastPresence(message.workspaceId);
        return;
      case 'presence': {
        const before = new Set([...conn.subscriptions]);
        conn.status = message.status;
        conn.openWorkspace = message.workspaceId;
        for (const workspaceId of before) this.broadcastPresence(workspaceId);
        return;
      }
      case 'task.subscribe': {
        const user = conn.user;
        await this.sessions().snapshot(message.taskId, user.id, (snapshot, workspaceId) => {
          conn.sessions.set(message.taskId, workspaceId);
          this.send(conn, snapshot);
        });
        return;
      }
      case 'task.unsubscribe':
        conn.sessions.delete(message.taskId);
        return;
      case 'lane.events':
        await this.sessions().laneEvents(
          message.taskId,
          conn.user.id,
          message.events,
          message.touched,
          message.agentId,
        );
        return;
      case 'lane.steer':
        await this.sessions().steer(
          message.taskId,
          conn.user.id,
          message.laneUserId,
          message.id,
          message.text,
        );
        return;
      case 'approval.answer':
        await this.sessions().answer(
          message.taskId,
          conn.user.id,
          message.laneUserId,
          message.requestId,
          message.approved,
        );
        return;
    }
  }

  /** Who is online in a workspace: one entry per person, merged across their machines. */
  async presenceOf(workspaceId: string): Promise<PresenceEntry[]> {
    const byUser = new Map<string, PresenceEntry>();
    await Promise.all(
      [...this.connections].map(async (conn) => {
        // Phones and machines (agentd) aren't people at a desk.
        if (
          !conn.user ||
          conn.client === 'mobile' ||
          conn.user.kind === 'service' ||
          !conn.subscriptions.has(workspaceId)
        )
          return;
        const access = await this.workspaceVisibility(workspaceId, conn.user.id);
        if (!access?.legacy) return;
        const existing = byUser.get(conn.user.id);
        const inWorkspace = conn.openWorkspace === workspaceId;
        byUser.set(conn.user.id, {
          userId: conn.user.id,
          name: conn.user.name,
          avatarUrl: conn.user.avatarUrl,
          status: existing?.status === 'active' || conn.status === 'active' ? 'active' : 'idle',
          inWorkspace: (existing?.inWorkspace ?? false) || inWorkspace,
        });
      }),
    );
    return [...byUser.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private broadcastPresence(workspaceId: string): void {
    // Presence is a full-state replacement and is not journaled, so compute it inside the
    // workspace's serial fanout job: an older presence calculation cannot overtake a newer one.
    void this.enqueueFanout(workspaceId, async () => {
      const text = this.record(workspaceId, {
        type: 'presence',
        workspaceId,
        online: await this.presenceOf(workspaceId),
      });
      await this.deliverWorkspace(workspaceId, text);
    });
  }

  sendWorkspace(workspaceId: string, message: ServerMessage): void {
    const text = this.record(workspaceId, message);
    void this.enqueueFanout(workspaceId, () => this.deliverWorkspace(workspaceId, text));
  }

  private async deliverWorkspace(workspaceId: string, text: string): Promise<void> {
    await Promise.all(
      [...this.connections].map(async (conn) => {
        if (!conn.user || !conn.subscriptions.has(workspaceId)) return;
        // Workspace-wide legacy artifacts do not become visible merely because someone can see one project.
        const access = await this.workspaceVisibility(workspaceId, conn.user.id);
        if (access?.legacy) this.sendText(conn, text);
      }),
    );
  }

  private enqueueFanout(workspaceId: string, job: () => Promise<void>): Promise<void> {
    const prior = this.fanoutQueues.get(workspaceId) ?? Promise.resolve();
    const run = prior.then(job);
    const tail = run.catch((error: unknown) => {
      this.deps.log?.(`hub fanout: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.fanoutQueues.set(workspaceId, tail);
    void tail.finally(() => {
      if (this.fanoutQueues.get(workspaceId) === tail) this.fanoutQueues.delete(workspaceId);
    });
    return run;
  }

  /**
   * Numbers a workspace change and keeps it a while, so an app that reconnects gets what it
   * missed in order. Returns the text to send (with `seq`).
   */
  private record(
    workspaceId: string,
    message: ServerMessage,
    writeJournal = true,
    projectId: string | null = null,
  ): string {
    if (!writeJournal || NOT_JOURNALED.has(message.type)) return JSON.stringify(message);
    const journal = this.journals.get(workspaceId) ?? { seq: 0, items: [] };
    this.journals.set(workspaceId, journal);
    const seq = ++journal.seq;
    const text = JSON.stringify({ ...message, seq, seqWorkspace: workspaceId });
    const now = Date.now();
    journal.items.push({ seq, at: now, text, projectId });
    while (
      journal.items.length > JOURNAL_MAX ||
      (journal.items.length && now - journal.items[0]!.at > JOURNAL_MS)
    )
      journal.items.shift();
    return text;
  }

  /** A (re)subscribing app: where the journal stands, then what it missed, in order. */
  private async catchUp(
    conn: Connection,
    workspaceId: string,
    since: { epoch: string; seq: number } | undefined,
    journal: JournalSnapshot,
  ): Promise<void> {
    let missed: string[] = [];
    let replayBase = journal.seq;
    let resync = false;
    if (since) {
      const oldest = journal.items[0]?.seq ?? journal.seq + 1;
      if (since.epoch !== this.epoch || since.seq > journal.seq || since.seq + 1 < oldest)
        resync = true;
      else {
        replayBase = since.seq;
        const items = journal.items.filter((i) => i.seq > since.seq);
        const projectIds = [...new Set(items.map((i) => i.projectId).filter(Boolean))] as string[];
        const allowed = new Map<string, boolean>();
        const access = conn.user ? await this.workspaceVisibility(workspaceId, conn.user.id) : null;
        if (conn.user)
          for (const projectId of projectIds)
            allowed.set(projectId, await this.projectVisible(projectId, conn.user.id));
        missed = items
          .filter((i) => (i.projectId ? allowed.get(i.projectId) : access?.legacy))
          .map((i) => i.text);
      }
    }
    this.send(conn, {
      type: 'subscribed',
      workspaceId,
      epoch: this.epoch,
      seq: journal.seq,
      replayed: missed.length,
      replayBase,
      resync,
    });
    for (const text of missed) this.sendText(conn, text);
  }

  private async workspaceVisibility(workspaceId: string, userId: string) {
    try {
      return await this.deps.workspaceAccess(workspaceId, userId);
    } catch (error) {
      this.deps.log?.(`hub access: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async experimentVisible(experimentId: string, userId: string): Promise<boolean> {
    try {
      return await this.deps.experimentAccess(experimentId, userId);
    } catch (error) {
      this.deps.log?.(`hub access: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private async projectVisible(projectId: string, userId: string): Promise<boolean> {
    try {
      return await this.deps.projectAccess(projectId, userId);
    } catch (error) {
      this.deps.log?.(`hub access: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private sessions(): TaskHandler {
    if (!this.sessionHandler) throw new Error('Tasks are not available');
    return this.sessionHandler;
  }

  /** To everyone following a session, plus (optionally) all of one person's machines. */
  sendTask(taskId: string, message: ServerMessage, alsoUserId?: string): void {
    for (const conn of this.connections) {
      if (conn.sessions.has(taskId) || (alsoUserId && conn.user?.id === alsoUserId))
        this.send(conn, message);
    }
  }

  /**
   * An organization-scoped experiment artifact. There is no workspace subscription that honestly
   * represents experiment access, so delivery is user/direct-device fanout filtered fresh per event.
   * These messages are invalidation signals rather than a replay journal: shells reload the home.
   */
  sendExperiment(experimentId: string, message: ServerMessage): void {
    // Fanout jobs are ordered per experiment even though experiment is organization-scoped; live
    // conversation messages cannot overtake one another merely because access checks resolve differently.
    void this.enqueueFanout(`experiment:${experimentId}`, async () => {
      const allowed = new Map<string, boolean>();
      await Promise.all(
        [...this.connections].map(async (conn) => {
          if (!conn.user) return;
          let visible = allowed.get(conn.user.id);
          if (visible === undefined) {
            visible = await this.experimentVisible(experimentId, conn.user.id);
            allowed.set(conn.user.id, visible);
          }
          if (visible) this.send(conn, message);
        }),
      );
    });
  }

  /**
   * A project-scoped artifact that belongs to no session (the project conversation): journaled in
   * workspace order, delivered to workspace subscribers who currently have access to the project.
   */
  sendProject(workspaceId: string, projectId: string, message: ServerMessage): void {
    const text = this.record(workspaceId, message, true, projectId);
    void this.enqueueFanout(workspaceId, async () => {
      await Promise.all(
        [...this.connections].map(async (conn) => {
          if (!conn.user || !conn.subscriptions.has(workspaceId)) return;
          if (await this.projectVisible(projectId, conn.user.id)) this.sendText(conn, text);
        }),
      );
    });
  }

  /**
   * Once to each machine following the workspace or the session (or the given person's).
   * Project-linked room events are journaled in workspace order, but workspace subscribers
   * receive them only when they currently have access to that project.
   */
  sendRoom(
    workspaceId: string,
    taskId: string,
    message: ServerMessage,
    alsoUserId?: string,
    projectId: string | null = null,
  ): void {
    const text = this.record(workspaceId, message, true, projectId);
    void this.enqueueFanout(workspaceId, async () => {
      await Promise.all(
        [...this.connections].map(async (conn) => {
          const direct = conn.sessions.has(taskId) || (alsoUserId && conn.user?.id === alsoUserId);
          let workspaceVisible = false;
          if (!direct && conn.subscriptions.has(workspaceId)) {
            if (!conn.user) workspaceVisible = false;
            else if (projectId)
              workspaceVisible = await this.projectVisible(projectId, conn.user.id);
            else {
              const access = await this.workspaceVisibility(workspaceId, conn.user.id);
              workspaceVisible = access?.legacy === true;
            }
          }
          if (direct || workspaceVisible) this.sendText(conn, text);
        }),
      );
    });
  }

  /** Whether any of this person's machines (not phones: they run no agents) is connected now. */
  isOnline(userId: string): boolean {
    for (const conn of this.connections)
      if (conn.user?.id === userId && conn.client === 'desktop') return true;
    return false;
  }

  /** Whether the person has a desktop window in use now (they see things there). */
  isActive(userId: string): boolean {
    for (const conn of this.connections)
      if (conn.user?.id === userId && conn.client === 'desktop' && conn.status === 'active')
        return true;
    return false;
  }

  /** To this person's desktops only: the machines that run agents. */
  sendMachines(userId: string, message: ServerMessage): void {
    for (const conn of this.connections)
      if (conn.user?.id === userId && conn.client === 'desktop') this.send(conn, message);
  }

  sendUser(userId: string, message: ServerMessage): void {
    for (const conn of this.connections) {
      if (conn.user?.id === userId) {
        if (message.type === 'user')
          conn.user = { ...conn.user, name: message.user.name, avatarUrl: message.user.avatarUrl };
        this.send(conn, message);
      }
    }
  }

  /** The account is gone: every app it is signed in to is told to sign out. */
  signOutUser(userId: string): void {
    for (const conn of this.connections)
      if (conn.user?.id === userId) conn.socket.close(CLOSE.unauthorized, 'Account deleted');
  }

  /** Stops one live session view, for example after project participation is revoked. */
  dropTask(userId: string, taskId: string): void {
    for (const conn of this.connections) if (conn.user?.id === userId) conn.sessions.delete(taskId);
  }

  /** Stops sending a workspace to someone who lost access to it. */
  dropSubscription(userId: string, workspaceId: string): void {
    let changed = false;
    for (const conn of this.connections) {
      if (conn.user?.id !== userId) continue;
      conn.subscriptionVersions.set(
        workspaceId,
        (conn.subscriptionVersions.get(workspaceId) ?? 0) + 1,
      );
      if (conn.subscriptions.delete(workspaceId)) changed = true;
      // Their live session views in that workspace stop too.
      for (const [taskId, ws] of conn.sessions)
        if (ws === workspaceId) conn.sessions.delete(taskId);
    }
    if (changed) this.broadcastPresence(workspaceId);
  }

  private send(conn: Connection, message: ServerMessage): void {
    this.sendText(conn, JSON.stringify(message));
  }

  private sendText(conn: Connection, text: string): void {
    if (conn.socket.readyState === conn.socket.OPEN) conn.socket.send(text);
  }

  /** Drops connections that stopped answering pings (closed laptops, dead networks). */
  private sweep(): void {
    for (const conn of this.connections) {
      if (!conn.alive) {
        conn.socket.terminate();
        continue;
      }
      conn.alive = false;
      conn.socket.ping();
    }
  }
}
