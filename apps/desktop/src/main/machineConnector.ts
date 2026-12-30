import { getRemoteUrl } from '@kovan/git-engine';
import { HARNESS_RESUME } from '@kovan/shared';
import type { Machine, MachineAgent, MachineRun, Task, Workspace } from '@kovan/shared';
import { hostname } from 'node:os';
import type { AgentAccount, AgentOption, ExternalHarness } from '../shared/agent.js';
import { EXTERNAL_HARNESSES } from '../shared/agent.js';
import type { ExternalAgent } from './harnesses/detect.js';

export interface MachineConnectorDeps {
  signedIn(): boolean;
  connectorInstanceId(): Promise<string>;
  request<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T>;
  bindings(): Promise<Record<string, string>>;
  settings(): Promise<{ agentOrder: AgentOption[] }>;
  externalAgents(): Promise<ExternalAgent[]>;
  accounts(): Promise<AgentAccount[]>;
  /** The session's checkout on this machine, made when needed. */
  checkout(session: Task): Promise<string>;
  /** Starts or steers the person's lane in the session on this machine. */
  prompt(
    session: Task,
    text: string,
    execution?: { harness: string; model: string | null },
  ): Promise<unknown>;
  /** Whether the person's lane for this session is actively running on this machine. */
  laneRunning(taskId: string): boolean;
  /** The lane's latest complete agent text for a session, when one is live here. */
  laneReply(taskId: string): string | null;
  /** The experiment publication failure for the lane's latest turn, when one is live here. */
  lanePublishWarning?(taskId: string): string | null;
  /** The local lane process/conversation id for a session, when it is live here. */
  laneId(taskId: string): string | null;
  /** Stops the local lane process for a session, when it is live here. */
  stopLane(taskId: string): boolean;
  appVersion: string;
  /** Test hook: one report every this many milliseconds. */
  intervalMs?: number;
}

type Registration = {
  machine: Machine;
  runs: MachineRun[];
  connectorInstanceActive?: boolean;
};

const machineName = () => (hostname().trim() || 'Kovan machine').slice(0, 60);

/** What exactly was sent for one attempt; retries may repeat text, steers may not repeat a turn. */
function launchFingerprint(run: MachineRun, instructions: string): string {
  return `${run.attempt}:${instructions.length}:${instructions}`;
}

/**
 * This desktop as the person's outbound machine connector. It registers once per organization,
 * reports the machine's repositories and runnable harnesses, claims first-class run assignments,
 * materializes their checkouts, executes or cancels them locally, and leases live runs through
 * the machine heartbeat. It never waits for inbound connections.
 */
export class MachineConnector {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private again = false;
  private readonly machineIds = new Map<string, string>();
  private readonly prepared = new Set<string>();
  /** Run id → the attempt/instructions most recently sent into a lane by this connector. */
  private readonly launched = new Map<string, string>();

  /**
   * Planning-dispatched runs awaiting their reply capture: session id → the run and whether
   * the lane was seen mid-turn. A re-mention steers the same open run, so the lane's next
   * reply answers every mention it has seen and posts against that run.
   */
  private readonly awaitingReply = new Map<string, { runId: string; seenRunning: boolean }>();
  private readonly runIds = new Map<string, string>();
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
  isAssigned(taskId: string): boolean {
    return this.assigned.has(taskId);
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
        this.reconcile(new Set());
        this.assigned = new Set();
        return;
      }
      const instanceId = await this.deps.connectorInstanceId();
      const [agents, repos] = await Promise.all([this.agents(), this.repos(workspaces)]);
      const orgIds = [...new Set(workspaces.map((w) => w.orgId))];
      const assigned = new Set<string>();
      let healthy = true;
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
            connectorInstanceId: instanceId,
            activeRuns: [...this.assigned]
              .map((taskId) => ({ taskId, runId: this.runIds.get(taskId) }))
              .filter(
                (x): x is { taskId: string; runId: string } =>
                  Boolean(x.runId) && this.deps.laneRunning(x.taskId),
              )
              .map((x) => x.runId),
          };
          const known = this.machineIds.get(orgId);
          const response = known
            ? await this.deps.request<Registration>(
                'POST',
                `/api/machines/${known}/heartbeat`,
                body,
              )
            : await this.deps.request<Registration>('POST', `/api/orgs/${orgId}/machines`, body);
          this.machineIds.set(orgId, response.machine.id);
          if (response.connectorInstanceActive !== false) {
            for (const run of response.runs) assigned.add(run.taskId);
            await Promise.all([...response.runs.map((run) => this.prepare(run, instanceId))]);
          }
        } catch (error) {
          healthy = false;
          if ((error as { status?: number }).status === 404) this.machineIds.delete(orgId);
          console.warn(`Machine connector (${orgId}):`, error);
        }
      if (healthy) {
        this.reconcile(assigned);
        this.assigned = assigned;
        await this.captureReplies(instanceId);
      } else this.assigned = assigned;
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

  private reconcile(current: Set<string>): void {
    for (const taskId of [...this.assigned]) {
      if (current.has(taskId)) continue;
      this.runIds.delete(taskId);
      this.awaitingReply.delete(taskId);
      this.deps.stopLane(taskId);
    }
  }

  /** Claims or maintains one assignment after materializing its checkout. */
  private async prepare(run: MachineRun, instanceId: string): Promise<void> {
    this.runIds.set(run.taskId, run.id);

    if (run.cancellationRequestedAt) {
      this.deps.stopLane(run.taskId);
      await this.report(run, 'cancelled', instanceId, { processId: this.deps.laneId(run.taskId) });
      this.launched.delete(run.id);
      return;
    }

    const instructions = run.instructions;
    if (run.status === 'queued' && instructions) {
      try {
        const claimed = await this.deps.request<{ run: MachineRun }>(
          'POST',
          `/api/machine-runs/${run.id}/claim`,
          { connectorInstanceId: instanceId },
        );
        run = claimed.run;
      } catch {
        return;
      }
    }

    const preparation = await this.checkout(run.taskId);
    if (!preparation.ready) {
      if (preparation.error && run.status !== 'running' && !this.deps.laneRunning(run.taskId)) {
        const reported = await this.report(run, 'failed', instanceId, {
          error: `Checkout failed: ${preparation.error}`,
        });
        if (reported) this.retryAfter.delete(run.taskId);
      }
      return;
    }
    if (!instructions) return;
    if (run.status === 'running') {
      // After a desktop restart the connector can still answer for a run already in flight:
      // restore its reply capture without starting duplicate work. Server-side lane capture
      // now normally wins this race; this remains the connector-side fallback. A mention that
      // changed the run's instructions is a steer into the same live lane, not a fresh run;
      // exact redelivery is suppressed by the launch fingerprint.
      try {
        const session = await this.session(run.taskId);
        if (session.kind === 'planning') {
          const existing = this.awaitingReply.get(run.taskId);
          this.awaitingReply.set(run.taskId, {
            runId: run.id,
            seenRunning: existing?.seenRunning || this.deps.laneRunning(run.taskId),
          });
        }
        const fingerprint = instructions ? launchFingerprint(run, instructions) : null;
        if (
          instructions &&
          fingerprint &&
          this.launched.has(run.id) &&
          this.launched.get(run.id) !== fingerprint
        ) {
          const execution = run.harness ? { harness: run.harness, model: run.model } : undefined;
          await this.deps.prompt(session, instructions, execution);
          this.launched.set(run.id, fingerprint);
        }
      } catch (error) {
        console.warn(`Machine run ${run.id} restore:`, error);
      }
      return;
    }
    if (run.status === 'queued') return;

    try {
      const session = await this.session(run.taskId);
      const execution = run.harness ? { harness: run.harness, model: run.model } : undefined;
      if (run.attempt > 1 && this.deps.laneRunning(run.taskId)) this.deps.stopLane(run.taskId);
      // Instructions can be steered into an already-running lane, but a lane this connector
      // launched must not receive the same assignment repeatedly.
      const fingerprint = launchFingerprint(run, instructions);
      if (!(this.launched.get(run.id) === fingerprint && this.deps.laneRunning(run.taskId)))
        await this.deps.prompt(session, instructions, execution);
      this.launched.set(run.id, fingerprint);
      await this.report(run, 'started', instanceId, { processId: this.deps.laneId(run.taskId) });
      if (session.kind === 'planning')
        this.awaitingReply.set(run.taskId, { runId: run.id, seenRunning: false });
    } catch (error) {
      await this.report(run, 'failed', instanceId, {
        error: error instanceof Error ? error.message : String(error),
        processId: this.deps.laneId(run.taskId),
      });
      console.warn(`Machine run ${run.id}:`, error);
    }
  }

  /** A session assigned to this machine gets its checkout here; the server learns where it is. */
  private async checkout(taskId: string): Promise<{ ready: boolean; error?: string }> {
    if (this.prepared.has(taskId)) return { ready: true };
    if (Date.now() < (this.retryAfter.get(taskId) ?? 0)) return { ready: false };
    try {
      const session = await this.session(taskId);
      const root = await this.deps.checkout(session);
      if (session.worktreePath !== root)
        await this.deps.request('PUT', `/api/tasks/${taskId}/checkout`, { path: root });
      this.prepared.add(taskId);
      this.retryAfter.delete(taskId);
      return { ready: true };
    } catch (error) {
      this.retryAfter.set(taskId, Date.now() + 5 * 60_000);
      console.warn(`Machine checkout ${taskId}:`, error);
      return { ready: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async report(
    run: MachineRun,
    outcome: 'started' | 'failed' | 'cancelled',
    instanceId: string,
    extra: { error?: string; processId?: string | null } = {},
  ): Promise<boolean> {
    return this.deps
      .request('POST', `/api/machine-runs/${run.id}/report`, {
        outcome,
        connectorInstanceId: instanceId,
        ...(run.status === 'queued' ? { attempt: run.attempt } : {}),
        ...extra,
      })
      .then(() => true)
      .catch(() => false);
  }

  private async session(taskId: string): Promise<Task> {
    const data = await this.deps.request<{ task: Task }>('GET', `/api/tasks/${taskId}`);
    return data.task;
  }

  private async agents(): Promise<MachineAgent[]> {
    const [detected, accounts, settings] = await Promise.all([
      this.deps.externalAgents(),
      this.deps.accounts(),
      this.deps.settings(),
    ]);
    const configured = new Set(settings.agentOrder.map((a) => a.harness));
    const modelsFor = (harness: string) => [
      ...new Set(
        settings.agentOrder
          .filter((step) => step.harness === harness)
          .map((step) => step.model)
          .filter((model): model is string => Boolean(model)),
      ),
    ];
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
          models: modelsFor(harness),
          resume: HARNESS_RESUME[harness] ?? false,
        },
      ];
    });
    return [
      {
        name: 'kovan',
        version: this.deps.appVersion.slice(0, 80),
        ready: configured.has('kovan'),
        works: configured.has('kovan'),
        models: modelsFor('kovan'),
        resume: false,
      },
      ...external,
    ];
  }

  /**
   * Posts the lane's reply for mention-dispatched planning runs once their turn finishes:
   * the lane must have been seen running first, so an idle lane at launch time doesn't get
   * its stale tail posted as the answer.
   */
  private async captureReplies(instanceId: string): Promise<void> {
    for (const [taskId, pending] of [...this.awaitingReply]) {
      if (this.deps.laneRunning(taskId)) {
        pending.seenRunning = true;
        continue;
      }
      if (!pending.seenRunning) continue;
      this.awaitingReply.delete(taskId);
      const text = this.deps.laneReply(taskId)?.trim();
      if (!text) continue;
      const publishWarning = this.deps.lanePublishWarning?.(taskId);
      const reply = publishWarning
        ? `${text}\n\nKovan could not publish the experiment files: ${publishWarning}`
        : text;
      try {
        await this.deps.request('POST', `/api/machine-runs/${pending.runId}/reply`, {
          text: reply.slice(0, 20000),
          connectorInstanceId: instanceId,
        });
      } catch (error) {
        console.warn(`Machine run ${pending.runId} reply:`, error);
      }
    }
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
