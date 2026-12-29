import type { AgentEvent } from '@kovan/harness';
import { describe, expect, it } from 'vitest';
import { AcpUpdateTranslator } from './translate.js';

function harness(): {
  events: AgentEvent[];
  push: (u: Record<string, unknown>) => void;
  t: AcpUpdateTranslator;
} {
  const events: AgentEvent[] = [];
  const t = new AcpUpdateTranslator('turn-1', '/repo', 'devin · default', (e) => events.push(e));
  return { events, t, push: (u) => t.push(u) };
}

describe('AcpUpdateTranslator', () => {
  it('streams message chunks as text and thought chunks as reasoning', () => {
    const { events, push } = harness();
    push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } });
    push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } });
    push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } });
    expect(
      events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text),
    ).toEqual(['hello', ' world']);
    expect(events.find((e) => e.type === 'reasoning')).toMatchObject({ text: 'hmm' });
    expect(events[0]).toMatchObject({ type: 'turn_start', model: 'devin · default' });
  });

  it('pairs tool_call with its completion update', () => {
    const { events, push } = harness();
    push({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      title: 'Run pnpm test',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'pnpm test' },
    });
    push({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    });
    expect(events.find((e) => e.type === 'tool_start')).toMatchObject({
      id: 'tc1',
      name: 'shell',
      summary: 'Run pnpm test',
    });
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({
      id: 'tc1',
      ok: true,
      output: 'ok',
    });
  });

  it('uses devin vendor metadata for MCP tool names when present', () => {
    const { events, push } = harness();
    push({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc2',
      title: 'Use tool get_team_context',
      kind: 'other',
      status: 'in_progress',
      _meta: { 'cognition.ai': { inferenceToolName: 'mcp__kovan__get_team_context' } },
    });
    expect(events.find((e) => e.type === 'tool_start')).toMatchObject({
      name: 'mcp__kovan__get_team_context',
    });
  });

  it('ignores non-lane updates without crashing', () => {
    const { events, push } = harness();
    push({ sessionUpdate: 'plan', entries: [] });
    push({ sessionUpdate: 'usage_update', used: 5, size: 100 });
    push({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    push({ sessionUpdate: 'config_option_update', configOptions: [] });
    push({ sessionUpdate: 'session_info_update', title: 'x' });
    push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } });
    push({ sessionUpdate: 'ext_some_vendor_thing', data: {} });
    expect(events.length).toBe(0);
  });

  it('usage emits from the prompt response usage object', () => {
    const { events, t } = harness();
    t.usage({ inputTokens: 50, outputTokens: 10, cachedReadTokens: 5, thoughtTokens: 2 });
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      model: 'devin · default',
      estimated: false,
      usage: {
        promptTokens: 50,
        completionTokens: 10,
        cachedTokens: 5,
        reasoningTokens: 2,
        cost: null,
      },
    });
  });

  it('finish closes open tools and is exactly-once', () => {
    const { events, push, t } = harness();
    push({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc9',
      kind: 'execute',
      status: 'in_progress',
      title: 'x',
    });
    t.finish('error', 'died');
    t.finish('error', 'died again');
    const ends = events.filter((e) => e.type === 'turn_end');
    expect(ends.length).toBe(1);
    expect(ends[0]).toMatchObject({ reason: 'error', error: 'died' });
    expect(events.find((e) => e.type === 'tool_end')).toMatchObject({ id: 'tc9', ok: false });
    expect(t.finished).toBe(true);
  });

  it('masks secrets in tool args', () => {
    const { events, push } = harness();
    push({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc3',
      kind: 'execute',
      title: 'x',
      rawInput: { api_key: 'sk-secret-value', other: 'visible' },
    });
    const start = events.find((e) => e.type === 'tool_start') as { args: Record<string, unknown> };
    expect(String(start.args['api_key'])).not.toBe('sk-secret-value');
    expect(start.args['other']).toBe('visible');
  });

  it('relativizes paths under the lane root', () => {
    const { events, push } = harness();
    push({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc4',
      kind: 'edit',
      status: 'in_progress',
      locations: [{ path: '/repo/src/a.ts' }],
      rawInput: {},
    });
    expect(events.find((e) => e.type === 'tool_start')).toMatchObject({ path: 'src/a.ts' });
  });
});
