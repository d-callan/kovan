import type { AgentEvent, ApprovalRequest } from '@kovan/harness';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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

// The runner spawns `<binary> acp`; this shim forwards to node + the fake ACP agent.
function fakeAcpBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kovan-detached-acp-shim-'));
  const shim = join(dir, 'fake-acp');
  const fake = join(import.meta.dirname, 'harnesses', 'test', 'fake-acp-agent.mjs');
  writeFileSync(
    shim,
    `#!/bin/sh\nif [ "$1" = "acp" ]; then exec ${process.execPath} ${fake} "$@"; fi\necho "bad args" >&2; exit 1\n`,
  );
  chmodSync(shim, 0o755);
  return shim;
}

function host(binary: string, root: string, dataDir: string): AgentHost {
  return {
    emit: () => undefined,
    team: { harnessTools: () => [], turnNote: async () => null },
    snapshot: async () => null,
    mirror: () => undefined,
    notify: () => undefined,
    isRepo: () => true,
    reportUsage: () => undefined,
    agentBinary: async () => binary,
    accountEnv: async () => ({ KOVAN_AGENT_ACCOUNT: 'devin-account' }),
    firstAccount: async () => 'devin-account',
    pathEnv: async () => process.env['PATH'] ?? '',
    mcpConfig: async () => join(dataDir, 'unused-mcp.json'),
    mcpServer: () => ({ command: process.execPath, args: ['missing-mcp.js'], env: {} }),
    dataDir: () => dataDir,
    detachedBridge: async () => {
      throw new Error('ACP detached runs do not use the Claude/Codex bridge');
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

describe('detached external harness execution', () => {
  it('runs Devin over ACP with run-scoped approvals and a clean worktree', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kovan-detached-run-'));
    const root = join(base, 'repo');
    const dataDir = join(base, 'data');
    mkdirSync(root, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });

    const binary = fakeAcpBinary();
    const manager = new AgentManager(
      dataDir,
      new ProviderKeys(dataDir, null),
      new CustomProviders(dataDir),
      host(binary, root, dataDir),
    );
    const events: AgentEvent[] = [];
    const approvalDetails: string[] = [];
    const end = await manager.runDetached({
      root,
      harness: 'devin',
      account: 'devin-account',
      model: 'default',
      effort: null,
      mode: 'allow',
      task: 'fix the tests',
      approve: async (request: ApprovalRequest) => {
        approvalDetails.push(`${request.tool}:${request.detail}`);
        return true;
      },
      onEvent: (event) => events.push(event),
      signal: new AbortController().signal,
    });

    expect(end).toMatchObject({ type: 'turn_end', reason: 'done' });
    expect(approvalDetails).toEqual(['Bash:pnpm test']);
    const approval = events.find((event) => event.type === 'approval');
    expect(approval).toMatchObject({
      type: 'approval',
      request: { tool: 'Bash', detail: 'pnpm test' },
    });
    expect(
      events.find((event) => event.type === 'approval_resolved' && event.approved),
    ).toBeTruthy();
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', reason: 'done' });
    expect(readFileSync(join(root, '.devin', 'config.local.json'), 'utf8')).toContain('kovan');
    const status = execFileSync('git', ['status', '--short'], { cwd: root }).toString();
    expect(status).not.toContain('.devin/config.local.json');
  });
});
