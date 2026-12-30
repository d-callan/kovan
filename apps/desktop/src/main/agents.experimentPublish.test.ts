import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationEvent } from '../shared/agent.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';
import { AgentManager, ProviderKeys, type AgentHost } from './agents.js';
import { CustomProviders } from './customProviders.js';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (data: Buffer) => data.toString(),
  },
}));

type TestLive = object;
type Internals = {
  live: Map<string, TestLive>;
  onAgentEvent(live: TestLive, event: ConversationEvent): void;
};

function host(dataDir: string, mirrored: string[], publishCalls: string[]): AgentHost {
  return {
    emit: () => undefined,
    team: { harnessTools: () => [], turnNote: async () => null },
    snapshot: async () => null,
    publishExperiment: async (session) => {
      publishCalls.push(session.branch ?? '');
      // Make the ordering guarantee meaningful: the turn end must wait for this async work.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        ok: true,
        branch: session.branch ?? '',
        commit: 'abc123',
        capturedWork: true,
        error: null,
      };
    },
    mirror: (_session, event) => {
      mirrored.push(event.type);
    },
    notify: () => undefined,
    isRepo: () => true,
    reportUsage: () => undefined,
    agentBinary: async () => null,
    pathEnv: async () => process.env['PATH'] ?? '',
    mcpConfig: async () => join(dataDir, 'unused-mcp.json'),
    mcpServer: () => ({ command: process.execPath, args: ['missing-mcp.js'], env: {} }),
    dataDir: () => dataDir,
    detachedBridge: async () => {
      throw new Error('not used');
    },
    detachedMcpEntry: () => join(dataDir, 'unused-claude-mcp.js'),
    limits: {
      open: async () => true,
      report: async () => undefined,
      full: async () => {
        throw new Error('not used');
      },
      list: async () => [],
    },
    settings: async () => DEFAULT_SETTINGS,
    workspaceOf: async () => null,
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for conversation events');
}

describe('experiment publication ordering', () => {
  it('publishes experiment output before every lane turn end is mirrored', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kovan-agent-publish-order-'));
    const root = join(base, 'repo');
    const dataDir = join(base, 'data');
    const mirrored: string[] = [];
    const publishCalls: string[] = [];
    const manager = new AgentManager(
      dataDir,
      new ProviderKeys(dataDir, null),
      new CustomProviders(dataDir),
      host(dataDir, mirrored, publishCalls),
    );
    const conversation = await manager.create(
      root,
      { harness: 'kovan', model: 'default', effort: null, mode: 'allow' },
      {
        id: 'experiment-task',
        workspaceId: 'workspace',
        title: 'Experiment execution',
        branch: 'experiment/publication-order',
        experimentId: 'experiment',
      },
    );
    const internal = manager as unknown as Internals;
    const live = internal.live.get(conversation.id);
    expect(live).toBeTruthy();

    internal.onAgentEvent(live!, { type: 'turn_start', turnId: 'one', model: 'default' });
    internal.onAgentEvent(live!, { type: 'turn_end', turnId: 'one', reason: 'done', cost: 0 });
    await waitFor(() => mirrored.includes('turn_end'));

    expect(publishCalls).toEqual(['experiment/publication-order']);
    expect(mirrored.indexOf('experiment_publish')).toBeGreaterThanOrEqual(0);
    expect(mirrored.indexOf('experiment_publish')).toBeLessThan(mirrored.indexOf('turn_end'));

    // The execution presence is continuous across mentions, so publication is per turn, not
    // only for the first turn that happened to publish.
    internal.onAgentEvent(live!, { type: 'turn_start', turnId: 'two', model: 'default' });
    internal.onAgentEvent(live!, { type: 'turn_end', turnId: 'two', reason: 'done', cost: 0 });
    await waitFor(() => mirrored.filter((type) => type === 'turn_end').length === 2);
    expect(publishCalls).toEqual(['experiment/publication-order', 'experiment/publication-order']);
  });
});
