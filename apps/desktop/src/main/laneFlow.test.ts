import type { Task } from '@kovan/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Conversation, ConversationConfig } from '../shared/agent.js';
import type { Settings } from '../shared/settings.js';
import type { AgentManager } from './agents.js';
import type { BrainClient } from './brain.js';
import { LaneFlow } from './laneFlow.js';
import type { WindowContext } from './windowContext.js';

function planningTask(kind: Task['kind']): Task {
  return {
    id: 'task-1',
    workspaceId: 'workspace-1',
    title: 'Plan the rollout',
    kind,
    participants: [{ userId: 'user-1', mode: 'join' }],
  } as Task;
}

function settings(): Settings {
  return {
    ...({} as Settings),
    agentEffort: 'medium',
    agentOrder: [
      { harness: 'kovan', model: 'auto' },
      { harness: 'claude-code', model: 'sonnet' },
      { harness: 'antigravity', model: 'default' },
      { harness: 'devin', model: 'default' },
    ],
  };
}

function harness(ready: Record<string, boolean> = {}) {
  const created: ConversationConfig[] = [];
  const agents = {
    laneConversation: () => null,
    laneOf: async () => null,
    create: async (_root: string, config: ConversationConfig) => {
      created.push(config);
      return { id: `lane-${created.length}` } as Conversation;
    },
    send: vi.fn(async () => {}),
    running: () => false,
    stop: () => {},
  } as unknown as AgentManager;
  const ctx = {
    workspace: { root: '/main', isRepo: true },
    agents,
  } as WindowContext;
  const flow = new LaneFlow({
    brain: {
      status: () => ({ user: { id: 'user-1', name: 'Alice' } }),
      request: vi.fn(async () => ({})),
    } as unknown as BrainClient,
    bindings: { all: async () => ({ 'workspace-1': '/main' }) } as never,
    contexts: () => [ctx],
    settings: async () => settings(),
    harnessReady: async (h) => ready[h] ?? true,
    checkout: async () => '/checkout',
  });
  return { created, flow };
}

describe('lane flow execution choice', () => {
  it('uses a resumable configured harness for planning lanes instead of the first default', async () => {
    const { created, flow } = harness();
    await flow.prompt(planningTask('planning'), 'What is weakest in this plan?');
    expect(created[0]).toMatchObject({ harness: 'antigravity', model: 'default' });
  });

  it('skips a resumable harness whose local account or binary is not ready', async () => {
    const { created, flow } = harness({ antigravity: false });
    await flow.prompt(planningTask('planning'), 'Use the ready resumable harness.');
    expect(created[0]).toMatchObject({ harness: 'devin', model: 'default' });
  });

  it('keeps the normal first configured agent for implementation lanes', async () => {
    const { created, flow } = harness();
    await flow.prompt(planningTask('task'), 'Implement the first step.');
    expect(created[0]).toMatchObject({ harness: 'kovan', model: 'auto' });
  });

  it('honors an explicit machine execution choice before either default', async () => {
    const { created, flow } = harness();
    await flow.prompt(planningTask('planning'), 'Use the assigned harness.', {
      harness: 'claude-code',
      model: 'sonnet',
    });
    expect(created[0]).toMatchObject({ harness: 'claude-code', model: 'sonnet' });
  });
});
