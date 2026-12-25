import type { Machine, Session, Workspace } from '@kovan/shared';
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
} as Session;
const machine = { id: 'm1', name: 'laptop' } as Machine;

function harness(
  requests: { method: string; path: string; body?: unknown }[],
  state: { started: boolean; running: boolean },
) {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    requests.push({ method, path, ...(body === undefined ? {} : { body }) });
    if (method === 'GET' && path === '/api/workspaces') return { workspaces: [workspace] } as T;
    if (method === 'POST' && path === '/api/sessions/s1/machine-run') {
      if ((body as { outcome?: string }).outcome === 'started') state.started = true;
      return {} as T;
    }
    const work = state.started
      ? [{ sessionId: 's1' }]
      : [
          {
            sessionId: 's1',
            instructions: 'Fix the cart total',
            harness: 'claude-code',
            model: 'sonnet',
          },
        ];
    if (method === 'POST' && path === '/api/orgs/o1/machines') return { machine, work } as T;
    if (method === 'POST' && path === '/api/machines/m1/heartbeat') return { machine, work } as T;
    if (method === 'GET' && path === '/api/sessions/s1') return { session } as T;
    if (method === 'PUT' && path === '/api/sessions/s1/checkout') return {} as T;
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
  checkout: (session: Session) => Promise<string>,
  signedIn = true,
  prompts: { session: Session; text: string; execution?: unknown }[] = [],
  state = { started: false, running: false },
) {
  return new MachineConnector({
    signedIn: () => signedIn,
    request: harness(requests, state),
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
    prompt: async (session, text, execution) => {
      state.running = true;
      prompts.push({ session, text, execution });
    },
    laneRunning: () => state.running,
    appVersion: '0.10.0',
  });
}

describe('machine connector', () => {
  it('registers the desktop, advertises configured harnesses and prepares assigned checkouts', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Session) => '/tmp/session-checkout');
    const prompts: { session: Session; text: string }[] = [];
    await connector(requests, checkout, true, prompts).tick();

    const registration = requests.find((r) => r.path === '/api/orgs/o1/machines');
    expect(registration?.body).toMatchObject({
      platform: `${process.platform}-${process.arch}`,
      connectorVersion: '0.10.0',
      repos: [{ remote: 'github.com/acme/shop', path: '/tmp/shop' }],
    });
    const agents = (registration?.body as { agents: { name: string; ready: boolean }[] }).agents;
    expect(agents).toContainEqual({
      name: 'kovan',
      version: '0.10.0',
      ready: true,
      works: true,
    });
    expect(agents).toContainEqual({
      name: 'claude-code',
      version: '1.0',
      ready: true,
      works: true,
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
      path: '/api/sessions/s1/machine-run',
      body: { machineId: 'm1', outcome: 'started' },
    });
    expect(requests).toContainEqual({
      method: 'PUT',
      path: '/api/sessions/s1/checkout',
      body: { path: '/tmp/session-checkout' },
    });
  });

  it('heartbeats the registered machine and does not prepare the same session twice', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Session) => '/tmp/session-checkout');
    const c = connector(requests, checkout);
    await c.tick();
    expect(c.isAssigned('s1')).toBe(true);
    await c.tick();
    expect(requests.filter((r) => r.path === '/api/orgs/o1/machines')).toHaveLength(1);
    const heartbeats = requests.filter((r) => r.path === '/api/machines/m1/heartbeat');
    expect(heartbeats).toHaveLength(1);
    expect((heartbeats[0]?.body as { activeSessions?: string[] }).activeSessions).toEqual(['s1']);
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('runs redelivered instructions again after a retry when the lane is not running', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Session) => '/tmp/session-checkout');
    const prompts: { session: Session; text: string; execution?: unknown }[] = [];
    const state = { started: false, running: false };
    const c = connector(requests, checkout, true, prompts, state);
    await c.tick();
    expect(prompts).toHaveLength(1);

    state.running = false;
    state.started = false;
    await c.tick();
    expect(prompts).toHaveLength(2);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(
      requests.filter(
        (r) =>
          r.path === '/api/sessions/s1/machine-run' &&
          (r.body as { outcome?: string }).outcome === 'started',
      ),
    ).toHaveLength(2);
  });

  it('reports an already-running lane instead of prompting it twice', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Session) => '/tmp/session-checkout');
    const prompts: { session: Session; text: string; execution?: unknown }[] = [];
    const state = { started: false, running: false };
    const c = connector(requests, checkout, true, prompts, state);
    await c.tick();
    state.started = false;
    await c.tick();
    expect(prompts).toHaveLength(1);
    expect(state.started).toBe(true);
  });

  it('sends instructions into an already-running lane this connector did not start', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const checkout = vi.fn(async (_session: Session) => '/tmp/session-checkout');
    const prompts: { session: Session; text: string; execution?: unknown }[] = [];
    const state = { started: false, running: true };
    await connector(requests, checkout, true, prompts, state).tick();
    expect(prompts).toHaveLength(1);
    expect(state.started).toBe(true);
  });

  it('stays quiet while signed out', async () => {
    const requests: { method: string; path: string; body?: unknown }[] = [];
    await connector(requests, vi.fn(), false).tick();
    expect(requests).toEqual([]);
  });
});
