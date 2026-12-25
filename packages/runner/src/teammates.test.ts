import { describe, expect, it } from 'vitest';
import type { ExecutionBinding } from './run.js';
import type { StartSubagent, SubagentOutcome } from './subagents.js';
import { TeammateRunner } from './teammates.js';

const ME = { id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'alice' };
const TERN = 'bbbbbbbb-0000-4000-8000-000000000003';

function outcome(status: SubagentOutcome['status'] = 'integrated'): SubagentOutcome {
  return {
    status,
    detail: status === 'integrated' ? null : 'no',
    reply: status === 'integrated' ? 'Done.' : null,
    checks: { passed: status === 'integrated' ? 1 : 0, total: 1 },
    results: [],
    verification: status === 'integrated' ? 'verified' : 'failed',
    untested: [],
    impact: null,
  };
}

function setup(options: { execution?: ExecutionBinding | null } = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const started: StartSubagent[] = [];
  const lanes: Record<string, unknown>[] = [];
  const preferences: ({ harness: string; model: string } | null | undefined)[] = [];
  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/api/sessions/session-1')
      return {
        session: {
          id: 'session-1',
          workspaceId: 'ws-1',
          title: 'Totals',
          participants: [
            {
              userId: TERN,
              name: 'Tern',
              kind: 'agent',
              hostId: ME.id,
              harness: 'devin',
              model: 'devin-default',
            },
          ],
        },
      } as T;
    if (method === 'GET' && path === '/api/workspaces/ws-1/agents')
      return {
        agents: [
          {
            id: TERN,
            name: 'Tern',
            model: 'kovan/jevrouter',
            effort: null,
            mode: 'allow',
            instructions: 'Writes tests.',
          },
        ],
      } as T;
    if (method === 'POST' && path === `/api/agents/${TERN}/spend`)
      return { monthSpent: 0, over: null } as T;
    return { ok: true } as T;
  };
  const runner = new TeammateRunner({
    request,
    me: () => ME,
    laneEvent: (_session, event, _touched, agentId) =>
      lanes.push({ ...(event as unknown as Record<string, unknown>), agentId }),
    subagents: {
      start: async (input) => {
        started.push(input);
        setTimeout(() => input.persona?.onSettled?.(outcome()), 1);
        return {} as never;
      },
      discard: async () => undefined,
      rework: async () => outcome(),
    },
    execution: async (_agent, preference) => {
      preferences.push(preference);
      return options.execution ?? null;
    },
    checkoutOf: async () => '/repo',
    notify: () => undefined,
  });
  return { runner, calls, started, lanes, preferences };
}

describe('TeammateRunner', () => {
  it('runs a directly delegated teammate on the host’s external execution binding', async () => {
    const t = setup({
      execution: { harness: 'devin', model: 'devin-default', effort: null, account: 'laptop' },
    });
    await t.runner.direct({
      sessionId: 'session-1',
      agentId: TERN,
      text: 'Add a test for total()',
      id: 'lane-1',
      fromUserId: ME.id,
      fromName: 'alice',
    });
    expect(t.started[0]).toMatchObject({
      harness: 'devin',
      account: 'laptop',
      model: 'devin-default',
      effort: null,
    });
    expect(t.preferences).toEqual([{ harness: 'devin', model: 'devin-default' }]);
    expect(t.calls).toContainEqual({
      method: 'PATCH',
      path: `/api/sessions/session-1/agents/${TERN}/execution`,
      body: { harness: 'devin', model: 'devin-default' },
    });
    expect(t.lanes).toContainEqual(
      expect.objectContaining({
        agentId: TERN,
        type: 'notice',
        text: 'Running with devin on this machine.',
      }),
    );
  });

  it('reports a called-in teammate back to the conversation it was called into', async () => {
    const t = setup();
    await t.runner.direct({
      sessionId: 'session-1',
      agentId: TERN,
      text: 'Why are refunds off?',
      id: 'call-1',
      fromUserId: ME.id,
      fromName: 'alice',
      mention: { context: null, reply: { kind: 'comment', commentId: 'c-1' } },
    });
    const answers = t.calls
      .filter((c) => c.path === '/api/sessions/session-1/mention/answer')
      .map((c) => (c.body as { status: string; text: string | null }).status);
    expect(answers).toEqual(['working', 'changed']);
    expect(
      t.calls.find((c) => c.path === '/api/sessions/session-1/mention/answer')?.body,
    ).toMatchObject({
      agentId: TERN,
      requestId: 'call-1',
      askerId: ME.id,
      reply: { kind: 'comment', commentId: 'c-1' },
    });
  });

  it('does not start a direct task once the teammate limit is reached', async () => {
    const t = setup();
    const lanes: Record<string, unknown>[] = [];
    const runner = new TeammateRunner({
      request: async <T>(method: string, path: string): Promise<T> => {
        if (method === 'GET' && path === '/api/sessions/session-1')
          return {
            session: {
              id: 'session-1',
              workspaceId: 'ws-1',
              title: 'Totals',
              participants: [{ userId: TERN, name: 'Tern', kind: 'agent', hostId: ME.id }],
            },
          } as T;
        if (method === 'GET' && path === '/api/workspaces/ws-1/agents')
          return {
            agents: [
              {
                id: TERN,
                name: 'Tern',
                model: 'm',
                effort: null,
                mode: 'allow',
                instructions: '',
              },
            ],
          } as T;
        if (method === 'POST' && path === `/api/agents/${TERN}/spend`)
          return { monthSpent: 2, over: "Tern's monthly limit is reached" } as T;
        return { ok: true } as T;
      },
      me: () => ME,
      laneEvent: (_s, event, _x, agentId) =>
        lanes.push({ ...(event as unknown as Record<string, unknown>), agentId }),
      subagents: {
        start: async () => {
          throw new Error('must not start');
        },
        discard: async () => undefined,
        rework: async () => outcome(),
      },
      checkoutOf: async () => '/repo',
      notify: () => undefined,
    });
    await runner.direct({
      sessionId: 'session-1',
      agentId: TERN,
      text: 'Add a test',
      id: 'lane-2',
      fromUserId: ME.id,
      fromName: 'alice',
    });
    expect(lanes).toContainEqual(
      expect.objectContaining({
        type: 'notice',
        text: "Not started: Tern's monthly limit is reached.",
      }),
    );
  });
});
