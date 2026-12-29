import { rm } from 'node:fs/promises';
import type { DiscoveryExperimentRun, Machine, MachineRun, Task, Workspace } from '@kovan/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAccount } from '../shared/agent.js';
import type { ExternalAgent } from './harnesses/detect.js';
import { MachineConnector } from './machineConnector.js';

const workspace = {
  id: 'w1',
  orgId: 'o1',
  name: 'shop',
  repoUrl: 'github.com/acme/shop',
} as Workspace;
const session = {
  id: 's1',
  workspaceId: 'w1',
  title: 'Cart',
  branch: 'kovan/cart',
  worktreePath: null,
} as Task;
const machine = { id: 'm1', name: 'laptop' } as Machine;

function makeRun(): MachineRun {
  return {
    id: 'r1',
    taskId: 's1',
    machineId: 'm1',
    instructions: 'Fix the cart total',
    harness: 'claude-code',
    model: 'sonnet',
    status: 'queued',
    attempt: 1,
    processId: null,
    claimedInstanceId: null,
    endReason: null,
    error: null,
    active: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claimedAt: null,
    startedAt: null,
    runHeartbeatAt: null,
    cancellationRequestedAt: null,
    endedAt: null,
  };
}

function harness(
  requests: { method: string; path: string; body?: unknown }[],
  state: { running: boolean },
  run: MachineRun,
) {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    requests.push({ method, path, ...(body === undefined ? {} : { body }) });
    if (method === 'GET' && path === '/api/workspaces') return { workspaces: [workspace] } as T;
    if (method === 'POST' && path === '/api/machine-runs/r1/claim') {
      run.status = 'claimed';
      run.claimedAt = new Date().toISOString();
      return { run: { ...run } } as T;
    }
    if (method === 'POST' && path === '/api/machine-runs/r1/report') {
      const outcome = (body as { outcome: MachineRun['status'] | 'started' }).outcome;
      run.status = outcome === 'started' ? 'running' : (outcome as MachineRun['status']);
      if (outcome === 'started') run.startedAt = new Date().toISOString();
      return { ...run } as T;
    }
    const experimentMatch = path.match(
      /^\/api\/discovery-experiment-runs\/([^/]+)\/(claim|start|complete)$/,
    );
    const experiment = (
      state as {
        experiment?: {
          run: DiscoveryExperimentRun;
          inputFiles: { path: string; contentBase64: string }[];
        };
      }
    ).experiment;
    if (experimentMatch && experiment && experimentMatch[1] === experiment.run.id) {
      const action = experimentMatch[2];
      if (action === 'claim') experiment.run.status = 'claimed';
      if (action === 'start') experiment.run.status = 'running';
      if (action === 'complete') {
        const outcome = body as { exitCode: number | null; error?: string };
        experiment.run.status =
          outcome.error === 'cancelled'
            ? 'cancelled'
            : outcome.exitCode === 0
              ? 'succeeded'
              : 'failed';
        experiment.run.exitCode = outcome.exitCode;
      }
      return { run: { ...experiment.run } } as T;
    }
    if (method === 'POST' && path === '/api/orgs/o1/machines')
      return {
        machine,
        runs: ((state as { runs?: MachineRun[] }).runs ?? [{ ...run }]) as MachineRun[],
        experimentRuns: experiment
          ? [{ run: { ...experiment.run }, inputFiles: experiment.inputFiles }]
          : [],
        connectorInstanceActive: (state as { active?: boolean }).active ?? true,
      } as T;
    if (method === 'POST' && path === '/api/machines/m1/heartbeat')
      return {
        machine,
        runs: ((state as { runs?: MachineRun[] }).runs ?? [{ ...run }]) as MachineRun[],
        experimentRuns: experiment
          ? [{ run: { ...experiment.run }, inputFiles: experiment.inputFiles }]
          : [],
        connectorInstanceActive: (state as { active?: boolean }).active ?? true,
      } as T;
    if (method === 'GET' && path === '/api/tasks/s1') return { task: session } as T;
    if (method === 'PUT' && path === '/api/tasks/s1/checkout') return {} as T;
    throw new Error(`${method} ${path}`);
  };
}

const external = (id: ExternalAgent['id'], supported = true): ExternalAgent => ({
  id,
  name: id,
  command: id,
  path: supported ? `/usr/bin/${id}` : null,
  version: '1.0',
  supported,
  reason: null,
});
const account = (harness: AgentAccount['harness']): AgentAccount => ({
  id: harness,
  harness,
  name: harness,
  createdAt: 0,
});

function connector(
  requests: { method: string; path: string; body?: unknown }[],
  checkout: (session: Task) => Promise<string>,
  signedIn = true,
  prompts: { session: Task; text: string; execution?: unknown }[] = [],
  state = { running: false },
  run = makeRun(),
  experimentBase = '/tmp/kovan-test-experiments',
) {
  return new MachineConnector({
    signedIn: () => signedIn,
    connectorInstanceId: async () => 'connector-instance-1',
    request: harness(requests, state, run),
    bindings: async () => ({ w1: '/tmp/shop' }),
    settings: async () => ({
      agentOrder: [
        { harness: 'kovan', model: 'auto' },
        { harness: 'claude-code', model: 'sonnet' },
      ],
    }),
    externalAgents: async () => [external('claude-code'), external('opencode', false)],
    accounts: async () => [account('claude-code')],
    checkout,
    experimentRoot: (runId) => `${experimentBase}/${runId}`,
    prompt: async (session, text, execution) => {
      state.running = true;
      prompts.push({ session, text, execution });
    },
    laneRunning: () => state.running,
    laneReply: () => (state as { reply?: string | null }).reply ?? null,
    laneId: () => (state.running ? 'lane-1' : null),
    stopLane: () => {
      (state as { stops?: number }).stops = ((state as { stops?: number }).stops ?? 0) + 1;
      state.running = false;
      return true;
    },
    appVersion: '0.10.0',
  });
}

describe('machine connector', () => {
  it('registers capabilities, claims assigned work and reports its local process', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string }[] = [];
    await connector(requests, checkout, true, prompts).tick();

    const registration = requests.find((r) => r.path === '/api/orgs/o1/machines');
    expect(registration?.body).toMatchObject({
      platform: `${process.platform}-${process.arch}`,
      connectorVersion: '0.10.0',
      connectorInstanceId: 'connector-instance-1',
      repos: [{ remote: 'github.com/acme/shop', path: '/tmp/shop' }],
    });
    const agents = (registration?.body as { agents: { name: string; ready: boolean }[] }).agents;
    expect(agents).toContainEqual({
      name: 'kovan',
      version: '0.10.0',
      ready: true,
      works: true,
      models: ['auto'],
      resume: false,
    });
    expect(agents).toContainEqual({
      name: 'claude-code',
      version: '1.0',
      ready: true,
      works: true,
      models: ['sonnet'],
      resume: false,
    });
    expect(agents.some((a) => a.name === 'opencode')).toBe(false);
    expect(checkout).toHaveBeenCalledWith(session);
    expect(prompts).toEqual([
      {
        session,
        text: 'Fix the cart total',
        execution: { harness: 'claude-code', model: 'sonnet' },
      },
    ]);
    expect(requests).toContainEqual({
      method: 'POST',
      path: '/api/machine-runs/r1/claim',
      body: { connectorInstanceId: 'connector-instance-1' },
    });
    expect(requests).toContainEqual({
      method: 'POST',
      path: '/api/machine-runs/r1/report',
      body: {
        outcome: 'started',
        connectorInstanceId: 'connector-instance-1',
        processId: 'lane-1',
      },
    });
    expect(requests).toContainEqual({
      method: 'PUT',
      path: '/api/tasks/s1/checkout',
      body: { path: '/tmp/session-checkout' },
    });
  });

  it('heartbeats active run ids and does not prepare the same checkout twice', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const state = { running: false };
    const c = connector(requests, checkout, true, [], state);
    await c.tick();
    expect(c.isAssigned('s1')).toBe(true);
    await c.tick();
    expect(requests.filter((r) => r.path === '/api/orgs/o1/machines')).toHaveLength(1);
    const heartbeats = requests.filter((r) => r.path === '/api/machines/m1/heartbeat');
    expect(heartbeats).toHaveLength(1);
    expect((heartbeats[0]?.body as { activeRuns?: string[] }).activeRuns).toEqual(['r1']);
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('runs redelivered instructions again after a retry when the lane is not running', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string; execution?: unknown }[] = [];
    const state = { running: false };
    const run = makeRun();
    const c = connector(requests, checkout, true, prompts, state, run);
    await c.tick();
    expect(prompts).toHaveLength(1);

    state.running = false;
    run.status = 'queued';
    run.claimedAt = null;
    run.startedAt = null;
    await c.tick();
    expect(prompts).toHaveLength(2);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(
      requests.filter(
        (r) =>
          r.path === '/api/machine-runs/r1/report' &&
          (r.body as { outcome?: string }).outcome === 'started',
      ),
    ).toHaveLength(2);
  });

  it('reports an already-running lane instead of prompting it twice', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string; execution?: unknown }[] = [];
    const state = { running: false };
    const run = makeRun();
    const c = connector(requests, checkout, true, prompts, state, run);
    await c.tick();
    run.status = 'claimed';
    await c.tick();
    expect(prompts).toHaveLength(1);
    expect(
      requests.filter(
        (r) =>
          r.path === '/api/machine-runs/r1/report' &&
          (r.body as { outcome?: string }).outcome === 'started',
      ),
    ).toHaveLength(2);
  });

  it('resumes a claimed run after a connector restart when no lane survived', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string; execution?: unknown }[] = [];
    const state = { running: false };
    const run = { ...makeRun(), status: 'claimed' as const, claimedAt: new Date().toISOString() };
    await connector(requests, checkout, true, prompts, state, run).tick();

    expect(requests.some((r) => r.path === '/api/machine-runs/r1/claim')).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      text: 'Fix the cart total',
      execution: { harness: 'claude-code', model: 'sonnet' },
    });
    expect(
      requests.some(
        (r) =>
          r.path === '/api/machine-runs/r1/report' &&
          (r.body as { outcome?: string }).outcome === 'started' &&
          (r.body as { processId?: string }).processId === 'lane-1',
      ),
    ).toBe(true);
  });

  it('claims executable work, reports checkout failure, and does not prompt', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => {
      throw new Error('worktree path already exists');
    });
    const prompts: { session: Task; text: string; execution?: unknown }[] = [];
    await connector(requests, checkout, true, prompts).tick();

    const claimIndex = requests.findIndex((r) => r.path === '/api/machine-runs/r1/claim');
    expect(claimIndex).toBeGreaterThanOrEqual(0);
    expect(prompts).toEqual([]);
    const reportIndex = requests.findIndex(
      (r) =>
        r.path === '/api/machine-runs/r1/report' &&
        (r.body as { outcome?: string }).outcome === 'failed',
    );
    expect(reportIndex).toBeGreaterThan(claimIndex);
    expect((requests[reportIndex]!.body as { error?: string }).error).toContain(
      'worktree path already exists',
    );
  });

  it('reports instruction-free checkout failure without claiming a harness run', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => {
      throw new Error("This workspace isn't set up on this machine yet.");
    });
    const run = { ...makeRun(), instructions: null };
    await connector(requests, checkout, true, [], { running: false }, run).tick();

    expect(requests.some((r) => r.path === '/api/machine-runs/r1/claim')).toBe(false);
    const report = requests.find(
      (r) =>
        r.path === '/api/machine-runs/r1/report' &&
        (r.body as { outcome?: string }).outcome === 'failed',
    );
    expect(report).toBeTruthy();
    expect((report!.body as { attempt?: number }).attempt).toBe(1);
    expect((report!.body as { error?: string }).error).toContain("isn't set up");
  });

  it('does not fail a live running lane when checkout maintenance fails', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => {
      throw new Error('worktree path already exists');
    });
    const state = { running: true };
    const run = {
      ...makeRun(),
      status: 'running' as const,
      claimedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      processId: 'lane-1',
    };
    await connector(requests, checkout, true, [], state, run).tick();

    expect(checkout).toHaveBeenCalled();
    expect(requests.some((r) => r.path === '/api/machine-runs/r1/report')).toBe(false);
    expect(state.running).toBe(true);
  });

  it('recovers promptly on explicit retry once a checkout conflict is resolved', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    let conflicted = true;
    const checkout = vi.fn(async (_session: Task) => {
      if (conflicted) throw new Error('worktree path already exists');
      return '/tmp/session-checkout';
    });
    const prompts: { session: Task; text: string; execution?: unknown }[] = [];
    const state = { running: false, runs: undefined as MachineRun[] | undefined };
    const run = makeRun();
    const c = connector(requests, checkout, true, prompts, state, run);
    await c.tick();
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(prompts).toEqual([]);

    conflicted = false;
    run.status = 'queued';
    run.attempt = 2;
    run.claimedAt = null;
    state.runs = [{ ...run }];
    await c.tick();

    expect(checkout).toHaveBeenCalledTimes(2);
    expect(prompts).toHaveLength(1);
    expect(
      requests.some(
        (r) =>
          r.path === '/api/machine-runs/r1/report' &&
          (r.body as { outcome?: string }).outcome === 'started',
      ),
    ).toBe(true);
  });

  it('prepares instruction-free machine assignments without claiming a harness run', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string }[] = [];
    const run = { ...makeRun(), instructions: null };
    await connector(requests, checkout, true, prompts, { running: false }, run).tick();
    expect(checkout).toHaveBeenCalledWith(session);
    expect(prompts).toEqual([]);
    expect(requests.some((r) => r.path === '/api/machine-runs/r1/claim')).toBe(false);
    expect(requests.some((r) => r.path === '/api/machine-runs/r1/report')).toBe(false);
  });

  it('stops a local lane when its server-side assignment disappears', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const state = { running: false, runs: undefined as MachineRun[] | undefined };
    const run = makeRun();
    const c = connector(requests, checkout, true, [], state, run);
    await c.tick();
    expect(c.isAssigned('s1')).toBe(true);
    expect(state.running).toBe(true);

    state.runs = [];
    await c.tick();
    expect(c.isAssigned('s1')).toBe(false);
    expect(state.running).toBe(false);
    expect((state as { stops?: number }).stops).toBe(1);
  });

  it('stops local lanes and ignores assignments after another connector instance wins', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string }[] = [];
    const state = { running: false, active: true };
    const c = connector(requests, checkout, true, prompts, state);
    await c.tick();
    expect(state.running).toBe(true);
    expect(c.isAssigned('s1')).toBe(true);

    state.active = false;
    await c.tick();
    expect(c.isAssigned('s1')).toBe(false);
    expect(state.running).toBe(false);
    expect((state as { stops?: number }).stops).toBe(1);
    expect(prompts).toHaveLength(1);
  });

  it('stops the old lane before prompting a retried attempt', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string }[] = [];
    const state = { running: false };
    const run = makeRun();
    const c = connector(requests, checkout, true, prompts, state, run);
    await c.tick();
    expect(prompts).toHaveLength(1);

    state.running = true;
    run.status = 'queued';
    run.attempt = 2;
    run.claimedAt = null;
    run.startedAt = null;
    await c.tick();
    expect((state as { stops?: number }).stops).toBe(1);
    expect(prompts).toHaveLength(2);
  });

  it('cancels a live run locally and reports the cancellation', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const state = { running: false };
    const run = makeRun();
    const c = connector(requests, checkout, true, [], state, run);
    await c.tick();
    run.cancellationRequestedAt = new Date().toISOString();
    await c.tick();
    expect(state.running).toBe(false);
    expect(requests).toContainEqual({
      method: 'POST',
      path: '/api/machine-runs/r1/report',
      body: { outcome: 'cancelled', connectorInstanceId: 'connector-instance-1', processId: null },
    });
  });

  it('executes assigned scratch experiments and reports logs, exit state, and artifacts', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const state = {
      running: false,
      runs: [] as MachineRun[],
      experiment: {
        run: {
          id: 'e1',
          discoveryId: 'd1',
          proposalId: null,
          title: 'Tiny experiment',
          status: 'queued',
          machineId: 'm1',
          createdBy: 'u1',
          command: 'sleep 0.2; cat input.txt > result.txt',
          attempt: 1,
          claimedInstanceId: null,
          exitCode: null,
          endReason: null,
          error: null,
          cancellationRequestedAt: null,
          active: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          claimedAt: null,
          startedAt: null,
          runHeartbeatAt: null,
          endedAt: null,
        } as DiscoveryExperimentRun,
        inputFiles: [
          { path: 'input.txt', contentBase64: Buffer.from('result\n').toString('base64') },
        ],
      },
    };
    const base = `/tmp/kovan-test-experiments-${process.pid}-e1`;
    const c = connector(requests, checkout, true, [], state, makeRun(), base);
    try {
      await c.tick();
      await vi.waitFor(() =>
        expect(requests.some((r) => r.path === '/api/discovery-experiment-runs/e1/start')).toBe(
          true,
        ),
      );
      await c.tick();
      const activeBeat = requests.filter((r) => r.path === '/api/machines/m1/heartbeat').at(-1)
        ?.body as { activeExperimentRuns?: string[] };
      expect(activeBeat.activeExperimentRuns).toEqual(['e1']);
      await vi.waitFor(() =>
        expect(requests.some((r) => r.path === '/api/discovery-experiment-runs/e1/complete')).toBe(
          true,
        ),
      );
      const completion = requests.find(
        (r) => r.path === '/api/discovery-experiment-runs/e1/complete',
      );
      expect(completion?.body).toMatchObject({
        connectorInstanceId: 'connector-instance-1',
        exitCode: 0,
      });
      const artifacts = (
        completion?.body as { artifacts: { path: string; contentBase64: string | null }[] }
      ).artifacts;
      const result = artifacts.find((artifact) => artifact.path === 'result.txt');
      expect(Buffer.from(result!.contentBase64!, 'base64').toString()).toBe('result\n');
    } finally {
      state.experiment.run.status = 'succeeded';
      await rm(base, { recursive: true, force: true });
    }
  }, 10_000);

  it('stays quiet while signed out', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    await connector(requests, vi.fn(), false).tick();
    expect(requests).toEqual([]);
  });

  it('posts the lane reply of a mention-dispatched planning run when its turn finishes', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const state = { running: false, reply: null as string | null };
    const c = connector(requests, checkout, true, [], state);
    const kind = session as { kind?: string };
    kind.kind = 'planning';
    try {
      // First tick: claims, prompts, reports started; the lane is mid-turn, nothing to post.
      await c.tick();
      expect(requests.some((r) => r.path === '/api/machine-runs/r1/reply')).toBe(false);

      // The turn ends with the agent's critique as its last text: the next tick posts it.
      state.running = false;
      state.reply = 'The plan should version the schema before the migration lands.';
      await c.tick();
      expect(requests).toContainEqual({
        method: 'POST',
        path: '/api/machine-runs/r1/reply',
        body: {
          text: 'The plan should version the schema before the migration lands.',
          connectorInstanceId: 'connector-instance-1',
        },
      });

      // Posted once: later idle ticks do not repost.
      await c.tick();
      expect(requests.filter((r) => r.path === '/api/machine-runs/r1/reply')).toHaveLength(1);
    } finally {
      kind.kind = 'task';
    }
  });

  it('restores reply capture for an in-flight planning run after a restart', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const prompts: { session: Task; text: string; execution?: unknown }[] = [];
    const state = { running: false, reply: null as string | null };
    const run = {
      ...makeRun(),
      status: 'running' as const,
      active: true,
      startedAt: new Date().toISOString(),
    };
    const c = connector(requests, checkout, true, prompts, state, run);
    const kind = session as { kind?: string };
    kind.kind = 'planning';
    try {
      await c.tick();
      expect(prompts).toEqual([]);
      expect(requests.some((r) => r.path === '/api/machine-runs/r1/report')).toBe(false);

      // The lane comes into view (or was already there), then finishes: capture resumes.
      state.running = true;
      await c.tick();
      state.running = false;
      state.reply = 'Recovered after the desktop restarted.';
      await c.tick();
      expect(requests).toContainEqual({
        method: 'POST',
        path: '/api/machine-runs/r1/reply',
        body: {
          text: 'Recovered after the desktop restarted.',
          connectorInstanceId: 'connector-instance-1',
        },
      });
    } finally {
      kind.kind = 'task';
    }
  });

  it('never posts replies for ordinary task sessions', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Task) => '/tmp/session-checkout');
    const state = { running: false, reply: 'task output' as string | null };
    const c = connector(requests, checkout, true, [], state);
    await c.tick();
    state.running = false;
    await c.tick();
    expect(requests.some((r) => r.path.includes('/reply'))).toBe(false);
  });
});
