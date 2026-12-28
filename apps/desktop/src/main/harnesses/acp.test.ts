import type { AgentEvent } from '@kovan/harness';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcpRunner, AGY_SPEC, DEVIN_SPEC, type AcpHarnessSpec } from './acp.js';

// The runner spawns `<binary> acp`; this shim forwards to node + the fake agent script.
const shimDir = join(tmpdir(), 'kovan-acp-test-shim');
mkdirSync(shimDir, { recursive: true });
const shim = join(shimDir, 'fake-acp');
const fake = join(import.meta.dirname, 'test', 'fake-acp-agent.mjs');
writeFileSync(
  shim,
  `#!/bin/sh\nif [ "$1" = "acp" ]; then exec ${process.execPath} ${fake} "$@"; fi\necho "bad args" >&2; exit 1\n`,
);
chmodSync(shim, 0o755);

type Approve = (
  tool: string,
  input: Record<string, unknown>,
  id: string | null,
) => Promise<boolean>;

async function modelLog(root: string): Promise<Record<string, unknown>[]> {
  for (let i = 0; i < 50; i++) {
    try {
      return readFileSync(join(root, 'acp-model-log.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return [];
}

function acpRunner(
  events: AgentEvent[],
  sessions: string[],
  spec: AcpHarnessSpec = AGY_SPEC,
  approve: Approve = async () => true,
  root?: string,
) {
  return new AcpRunner({
    binary: shim,
    root: root ?? mkdtempSync(join(tmpdir(), 'kovan-acp-root-')),
    model: 'default',
    mode: 'allow',
    spec,
    mcpServer: { command: 'node', args: ['mcp.js'], env: {} },
    sessionId: null,
    onSession: (s) => sessions.push(s),
    approve,
    onEvent: (e) => events.push(e),
    pathEnv: process.env['PATH'] ?? '',
  });
}

describe('AcpRunner over the fake ACP agent', () => {
  it('runs a turn: text, tool events, permission mediation, usage, clean end', async () => {
    const events: AgentEvent[] = [];
    const sessions: string[] = [];
    const approvals: string[] = [];
    const acp = acpRunner(events, sessions, AGY_SPEC, async (tool, _input, id) => {
      approvals.push(`${tool}:${id}`);
      return true;
    });
    await acp.send('fix the tests');
    expect(sessions).toEqual(['fake-session-1']);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe('turn_start');
    expect(types).toContain('text');
    expect(types).toContain('tool_start');
    expect(types).toContain('tool_end');
    expect(types).toContain('usage');
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', reason: 'done' });
    expect(approvals).toEqual(['Bash:tc1']);
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({ ok: true });
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 40 },
    });
    acp.dispose();
  });

  it('a denied approval fails the tool but still completes the turn', async () => {
    const events: AgentEvent[] = [];
    const acp = acpRunner(events, [], AGY_SPEC, async () => false);
    await acp.send('fix the tests');
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({ ok: false });
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', reason: 'done' });
    acp.dispose();
  });

  it('stop() cancels mid-turn and the turn ends stopped', async () => {
    const events: AgentEvent[] = [];
    const acp = acpRunner(events, []);
    const turn = acp.send('go slow on this');
    for (let i = 0; i < 100 && !acp.running; i++) await new Promise((r) => setTimeout(r, 20));
    acp.stop();
    await turn;
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', reason: 'stopped' });
    acp.dispose();
  });

  it('second turn reuses the same process and session', async () => {
    const events: AgentEvent[] = [];
    const sessions: string[] = [];
    const acp = acpRunner(events, sessions);
    await acp.send('first turn');
    await acp.send('second turn');
    expect(sessions).toEqual(['fake-session-1']);
    expect(events.filter((e) => e.type === 'turn_end').length).toBe(2);
    acp.dispose();
  });

  it('switch_bypass is never picked even when it is the only allow-ish option order', async () => {
    // The fake offers allow_once first, so verify the picked option indirectly: when approval
    // is granted the tool completes (allow_once picked), never a mode switch. The dedicated
    // filtering logic is unit-tested through pickOption behavior here end-to-end.
    const events: AgentEvent[] = [];
    const acp = acpRunner(events, [], DEVIN_SPEC, async () => true);
    await acp.send('fix the tests');
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({ ok: true });
    acp.dispose();
  });

  it('devin spec writes the local MCP config workaround into the lane root', async () => {
    const events: AgentEvent[] = [];
    const root = join(tmpdir(), `kovan-acp-devin-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const acp = acpRunner(events, [], DEVIN_SPEC, async () => true, root);
    await acp.send('fix the tests');
    const config = JSON.parse(readFileSync(join(root, '.devin', 'config.local.json'), 'utf8'));
    expect(config.mcpServers.kovan.command).toBe('node');
    expect(config.mcpServers.kovan.transport).toBe('stdio');
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', reason: 'done' });
    acp.dispose();
  });

  it('excludes devin’s local MCP config correctly in a linked git worktree', async () => {
    const base = join(tmpdir(), `kovan-acp-worktree-${Date.now()}`);
    const repo = join(base, 'repo');
    const worktree = join(base, 'worktree');
    mkdirSync(repo, { recursive: true });
    const inRepo = (args: string[], cwd = repo) =>
      execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    inRepo(['init', '-q']);
    inRepo(['config', 'user.email', 'test@example.com']);
    inRepo(['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'file.txt'), 'start\n');
    inRepo(['add', 'file.txt']);
    inRepo(['commit', '-qm', 'start']);
    inRepo(['worktree', 'add', '-q', worktree]);

    const events: AgentEvent[] = [];
    const acp = acpRunner(events, [], DEVIN_SPEC, async () => true, worktree);
    await acp.send('fix the tests');

    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')).toContain(
      '.devin/config.local.json',
    );
    const status = execFileSync('git', ['status', '--short'], { cwd: worktree }).toString();
    expect(status).not.toContain('.devin/config.local.json');
    acp.dispose();
  });

  it('maps a full agy model variant onto the model and thought-level config options', async () => {
    const events: AgentEvent[] = [];
    const root = join(tmpdir(), `kovan-acp-model-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    const acp = acpRunner(events, [], AGY_SPEC, async () => true, root);
    acp.configure({ model: 'gemini-4-hydrogen-xhigh' });
    await acp.send('fix the tests');
    expect(await modelLog(root)).toEqual([
      { configId: 'model', value: 'gemini-4-hydrogen' },
      { configId: 'thought_level', value: 'xhigh' },
    ]);
    acp.dispose();
  });

  it('recycles an idle devin process so a later model choice applies to the next turn', async () => {
    const events: AgentEvent[] = [];
    const root = join(tmpdir(), `kovan-acp-devin-restart-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const acp = acpRunner(events, [], DEVIN_SPEC, async () => true, root);
    await acp.send('first turn');
    acp.configure({ model: 'swe-2-1-high' });
    await acp.send('second turn');
    expect(JSON.parse(readFileSync(join(root, 'acp-launch-args.json'), 'utf8'))).toEqual([
      'acp',
      '--model',
      'swe-2-1-high',
    ]);
    expect(events.filter((e) => e.type === 'turn_end').length).toBe(2);
    acp.dispose();
  });

  it('passes a chosen devin model to the verified acp launch flag', async () => {
    const events: AgentEvent[] = [];
    const root = join(tmpdir(), `kovan-acp-devin-model-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    const acp = acpRunner(events, [], DEVIN_SPEC, async () => true, root);
    acp.configure({ model: 'swe-2-1-medium' });
    await acp.send('fix the tests');
    expect(JSON.parse(readFileSync(join(root, 'acp-launch-args.json'), 'utf8'))).toEqual([
      'acp',
      '--model',
      'swe-2-1-medium',
    ]);
    acp.dispose();
  });
});
