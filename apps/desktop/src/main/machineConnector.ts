import { getRemoteUrl } from '@kovan/git-engine';
import type { Machine, Session, Workspace } from '@kovan/shared';
import { hostname } from 'node:os';
import type { AgentAccount, AgentOption, ExternalHarness } from '../shared/agent.js';
import { EXTERNAL_HARNESSES } from '../shared/agent.js';
import type { ExternalAgent } from './harnesses/detect.js';

interface MachineAgent {
  name: string;
  version: string | null;
  ready: boolean;
  works: boolean;
}

export interface MachineConnectorDeps {
  signedIn(): boolean;
  request<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T>;
  bindings(): Promise<Record<string, string>>;
  settings(): Promise<{ agentOrder: AgentOption[] }>;
  externalAgents(): Promise<ExternalAgent[]>;
  accounts(): Promise<AgentAccount[]>;
  /** The session's checkout on this machine, made when needed. */
  checkout(session: Session): Promise<string>;
  /** Starts or steers the person's lane in the session on this machine. */
  prompt(
    session: Session,
    text: string,
    execution?: { harness: string; model: string | null },
  ): Promise<unknown>;
  /** Whether the person's lane for this session is actively running on this machine. */
  laneRunning(sessionId: string): boolean;
  appVersion: string;
  /** Test hook: one report every this many milliseconds. */
  intervalMs?: number;
}

const machineName = () => (hostname().trim() || 'Kovan machine').slice(0, 60);

/**
 * This desktop as the person's outbound machine connector. It registers once per organization,
 * reports the machine's repositories and runnable harnesses, materializes checkouts for sessions
 * assigned to it, and tells the server where those checkouts are. It never waits for inbound
 * connections; the heartbeat response is what brings assigned work back.
 */
export class MachineConnector {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private again = false;
  private readonly machineIds = new Map<string, string>();
  private readonly prepared = new Set<string>();
  private readonly launched = new Set<string>();
  private assigned = new Set<string>();
  private readonly retryAfter = new Map<string, number>();

  constructor(private readonly deps: MachineConnectorDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.deps.intervalMs ?? 30_000);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Whether this machine is the registered executor for a session. */
  isAssigned(sessionId: string): boolean {
    return this.assigned.has(sessionId);
  }

  /** Sign-in, a new binding or a settings change asks for a report soon. */
  syncSoon(): void {
    void this.tick();
  }

  async tick(): Promise<void> {
    if (!this.deps.signedIn() || this.ticking) {
      if (this.ticking) this.again = true;
      return;
    }
    this.ticking = true;
    try {
      const { workspaces } = await this.deps.request<{ workspaces: Workspace[] }>(
        'GET',
        '/api/workspaces',
      );
      if (workspaces.length === 0) {
        this.assigned = new Set();
        return;
      }
      const [agents, repos] = await Promise.all([this.agents(), this.repos(workspaces)]);
      const orgIds = [...new Set(workspaces.map((w) => w.orgId))];
      const assigned = new Set<string>();
      for (const orgId of orgIds)
        try {
          const orgRepos = repos.filter((r) =>
            workspaces.some((w) => w.orgId === orgId && w.id === r.workspaceId),
          );
          const body = {
            name: machineName(),
            platform: `${process.platform}-${process.arch}`.slice(0, 40),
            connectorVersion: this.deps.appVersion.slice(0, 40),
            slots: 2,
            agents,
            repos: orgRepos.map(({ remote, path }) => ({ remote, path })),
            activeSessions: [...this.assigned].filter((sessionId) =>
              this.deps.laneRunning(sessionId),
            ),
          };
          const known = this.machineIds.get(orgId);
          const response = known
            ? await this.deps.request<{
                machine: Machine;
                work: {
                  sessionId: string;
                  instructions?: string;
                  harness?: string;
                  model?: string;
                }[];
              }>('POST', `/api/machines/${known}/heartbeat`, body)
            : await this.deps.request<{
                machine: Machine;
                work: {
                  sessionId: string;
                  instructions?: string;
                  harness?: string;
                  model?: string;
                }[];
              }>('POST', `/api/orgs/${orgId}/machines`, body);
          this.machineIds.set(orgId, response.machine.id);
          for (const work of response.work) assigned.add(work.sessionId);
          await Promise.all(response.work.map((work) => this.prepare(response.machine.id, work)));
        } catch (error) {
          if ((error as { status?: number }).status === 404) this.machineIds.delete(orgId);
          console.warn(`Machine connector (${orgId}):`, error);
        }
      this.assigned = assigned;
    } catch (error) {
      console.warn('Machine connector:', error);
    } finally {
      this.ticking = false;
      if (this.again) {
        this.again = false;
        void this.tick();
      }
    }
  }

  /** A session assigned to this machine gets its checkout here; the server learns where it is. */
  private async prepare(
    machineId: string,
    work: { sessionId: string; instructions?: string; harness?: string; model?: string },
  ): Promise<void> {
    const sessionId = work.sessionId;
    if (!this.prepared.has(sessionId)) {
      if (Date.now() < (this.retryAfter.get(sessionId) ?? 0)) return;
      try {
        const { session } = await this.deps.request<{ session: Session }>(
          'GET',
          `/api/sessions/${sessionId}`,
        );
        const root = await this.deps.checkout(session);
        if (session.worktreePath !== root)
          await this.deps.request('PUT', `/api/sessions/${sessionId}/checkout`, { path: root });
        this.prepared.add(sessionId);
        this.retryAfter.delete(sessionId);
      } catch (error) {
        this.retryAfter.set(sessionId, Date.now() + 5 * 60_000);
        console.warn(`Machine assignment ${sessionId}:`, error);
        return;
      }
    }
    if (!work.instructions) return;
    const { session } = await this.deps.request<{ session: Session }>(
      'GET',
      `/api/sessions/${sessionId}`,
    );
    try {
      if (!(this.deps.laneRunning(sessionId) && this.launched.has(sessionId))) {
        await this.deps.prompt(
          session,
          work.instructions,
          work.harness ? { harness: work.harness, model: work.model ?? null } : undefined,
        );
        this.launched.add(sessionId);
      }
    } catch (error) {
      await this.deps
        .request('POST', `/api/sessions/${sessionId}/machine-run`, {
          machineId,
          outcome: 'failed',
          error: error instanceof Error ? error.message : String(error),
        })
        .catch(() => undefined);
      console.warn(`Machine assignment ${sessionId}:`, error);
      return;
    }
    try {
      await this.deps.request('POST', `/api/sessions/${sessionId}/machine-run`, {
        machineId,
        outcome: 'started',
      });
    } catch (error) {
      console.warn(`Machine assignment ${sessionId} start report:`, error);
    }
  }

  private async agents(): Promise<MachineAgent[]> {
    const [detected, accounts, settings] = await Promise.all([
      this.deps.externalAgents(),
      this.deps.accounts(),
      this.deps.settings(),
    ]);
    const configured = new Set(settings.agentOrder.map((a) => a.harness));
    const external = detected.flatMap((agent) => {
      if (!(EXTERNAL_HARNESSES as readonly string[]).includes(agent.id)) return [];
      const harness = agent.id as ExternalHarness;
      const account = accounts.some((a) => a.harness === harness);
      return [
        {
          name: harness,
          version: agent.version?.slice(0, 80) ?? null,
          ready: agent.supported && account,
          works: configured.has(harness),
        },
      ];
    });
    return [
      {
        name: 'kovan',
        version: this.deps.appVersion.slice(0, 80),
        ready: configured.has('kovan'),
        works: configured.has('kovan'),
      },
      ...external,
    ];
  }

  private async repos(workspaces: Workspace[]) {
    const bindings = await this.deps.bindings();
    const rows = await Promise.all(
      workspaces.map(async (workspace) => {
        const path = bindings[workspace.id];
        if (!path || path.length > 500) return null;
        const remote = ((await getRemoteUrl(path).catch(() => null)) ?? workspace.repoUrl)?.trim();
        if (!remote || remote.length > 300) return null;
        return { remote, path, workspaceId: workspace.id };
      }),
    );
    return rows.filter((r) => r !== null);
  }
}
