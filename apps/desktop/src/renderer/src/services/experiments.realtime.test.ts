import type { ExperimentMessage, ServerMessage } from '@kovan/shared';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
const on = vi.hoisted(() => vi.fn());

vi.mock('./api', () => ({ api: { invoke, on } }));

const { initExperiments, cancelExperimentExecution } = await import('./experiments');
const { getState, setState } = await import('../store');

type RealtimeHandler = (message: ServerMessage) => void;
let realtime: RealtimeHandler;

function message(id: string, experimentId = 'e1'): ExperimentMessage {
  return {
    id,
    experimentId,
    userId: 'u1',
    name: 'Ada',
    avatarUrl: null,
    body: `message ${id}`,
    createdAt: new Date().toISOString(),
  };
}

function openHome(messages: ExperimentMessage[]): void {
  setState({
    signedIn: true,
    orgs: [{ id: 'o1', role: 'owner' }] as never,
    currentOrgId: 'o1',
    experimentHome: {
      experimentId: 'e1',
      experiment: null,
      participants: [],
      messages,
      agentRequests: [],
      execution: null,
      repository: null,
      error: null,
    },
  });
}

async function waitForCalls(count: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (invoke.mock.calls.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for experiment requests');
}

describe('experiment desktop realtime state', () => {
  beforeAll(() => {
    initExperiments();
    const registration = on.mock.calls.find(([channel]) => channel === 'brain:message');
    if (!registration) throw new Error('experiment realtime handler was not registered');
    realtime = registration[1] as RealtimeHandler;
  });

  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async (_channel: string, method: string, path: string) => {
      if (method !== 'GET') throw new Error(`unexpected request ${method} ${path}`);
      if (path === '/api/me/experiment-agent-requests') return { requests: [] };
      if (path === '/api/me/experiment-agent-executions') return { executions: [] };
      if (path === '/api/experiments/e1/home')
        return {
          experiment: null,
          participants: [],
          messages: [],
          agentRequests: [],
          execution: { state: 'idle', agents: [] },
          repository: null,
        };
      if (path === '/api/orgs/o1/experiments') return { experiments: [] };
      throw new Error(`unexpected request ${method} ${path}`);
    });
  });

  it('appends open experiment conversation messages once and ignores other experiments', () => {
    openHome([message('m1')]);

    realtime({ type: 'experiment.message', message: message('m2') });
    realtime({ type: 'experiment.message', message: message('m2') });
    realtime({ type: 'experiment.message', message: message('elsewhere', 'e2') });

    expect(getState().experimentHome?.messages.map((item) => item.id)).toEqual(['m1', 'm2']);
  });

  it('reloads the inbox and open home when experiment execution changes', async () => {
    openHome([]);

    realtime({ type: 'experiment.changed', experimentId: 'e1', artifact: 'execution' });
    await waitForCalls(3);

    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'GET',
      '/api/me/experiment-agent-requests',
    );
    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'GET',
      '/api/me/experiment-agent-executions',
    );
    expect(invoke).toHaveBeenCalledWith('brain:request', 'GET', '/api/experiments/e1/home');
  });

  it('reloads the current organization list for experiment creation or lifecycle changes', async () => {
    openHome([]);

    realtime({
      type: 'experiment.changed',
      experimentId: 'new-experiment',
      artifact: 'experiment',
    });
    await waitForCalls(3);

    expect(invoke).toHaveBeenCalledWith('brain:request', 'GET', '/api/orgs/o1/experiments');
    expect(invoke).not.toHaveBeenCalledWith(
      'brain:request',
      'GET',
      '/api/experiments/new-experiment/home',
    );
  });

  it('does not probe an inaccessible experiment home when stopping lent execution elsewhere', async () => {
    setState({ experimentHome: null });
    invoke.mockImplementation(async (_channel: string, method: string, path: string) => {
      if (method === 'POST') return { ok: true };
      if (path === '/api/me/experiment-agent-requests') return { requests: [] };
      if (path === '/api/me/experiment-agent-executions') return { executions: [] };
      throw new Error(`unexpected request ${method} ${path}`);
    });

    await cancelExperimentExecution('inaccessible-experiment', 'agent-user');

    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'POST',
      '/api/experiments/inaccessible-experiment/executions/agent-user/cancel',
      {},
    );
    expect(invoke).not.toHaveBeenCalledWith(
      'brain:request',
      'GET',
      '/api/experiments/inaccessible-experiment/home',
    );
  });
});
