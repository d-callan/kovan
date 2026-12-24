#!/usr/bin/env node
// A stand-in for `agy acp` / `devin acp`: newline-delimited JSON-RPC (ACP) on stdio. It opens a
// session, and on prompt streams one text chunk, starts a shell-looking tool call that it asks
// permission for (waiting on the client's answer), finishes the tool per the answer, then
// resolves the prompt with usage. A prompt whose text contains "slow" hangs until cancelled, so
// the cancel path can be tested.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const note = (method, params) => send({ method, params });
let promptId = null;
let session = null;

const update = (u) => note('session/update', { sessionId: session, update: u });

function runTurn() {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working… ' } });
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc1',
    title: 'Run pnpm test',
    kind: 'execute',
    status: 'in_progress',
    locations: [],
    rawInput: { CommandLine: 'pnpm test' },
  });
  // The permission request: a server→client request the turn waits on.
  const permId = 9000;
  send({
    id: permId,
    method: 'session/request_permission',
    params: {
      sessionId: session,
      toolCall: {
        toolCallId: 'tc1',
        title: 'Run pnpm test',
        kind: 'execute',
        rawInput: { CommandLine: 'pnpm test' },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'No', kind: 'reject_once' },
        { optionId: 'switch_bypass', name: 'Bypass all', kind: 'switch_bypass' },
      ],
    },
  });
  pendingPermission = permId;
}

let pendingPermission = null;
let slowTimer = null;
writeFileSync(join(process.cwd(), 'acp-launch-args.json'), JSON.stringify(process.argv.slice(2)));

const configOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-helium',
    options: [
      { value: 'gemini-helium', name: 'Gemini Helium' },
      { value: 'gemini-4-hydrogen', name: 'Gemini Hydrogen' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
  },
];

function logConfig(configId, value) {
  const option = configOptions.find((o) => o.id === configId);
  if (option) option.currentValue = value;
  appendFileSync(
    join(process.cwd(), 'acp-model-log.jsonl'),
    JSON.stringify({ configId, value }) + '\n',
  );
}

function finishTurn(approved) {
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc1',
    status: approved ? 'completed' : 'failed',
    content: approved ? [{ type: 'content', content: { type: 'text', text: 'tests pass' } }] : [],
  });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done.' } });
  send({
    id: promptId,
    result: {
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, thoughtTokens: 5 },
    },
  });
  promptId = null;
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  // A response to our permission request (id, no method).
  if (m.id === pendingPermission && !m.method) {
    pendingPermission = null;
    const outcome = m.result?.outcome ?? {};
    finishTurn(outcome.outcome === 'selected' && String(outcome.optionId).startsWith('allow'));
    return;
  }
  if (!m.method) return;
  if (m.method === 'initialize')
    send({
      id: m.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: false, sse: false } },
      },
    });
  else if (m.method === 'session/new') {
    session = 'fake-session-1';
    send({
      id: m.id,
      result: {
        sessionId: session,
        modes: {
          currentModeId: 'accept-edits',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept edits' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        models: {
          currentModelId: 'gemini-helium-high',
          availableModels: [
            { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
            { modelId: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
            { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
            { modelId: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
            { modelId: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
            { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini Hydrogen (Medium)' },
            { modelId: 'gemini-4-hydrogen-high', name: 'Gemini Hydrogen (High)' },
            { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini Hydrogen (XHigh)' },
          ],
        },
        configOptions,
      },
    });
  } else if (m.method === 'session/load' || m.method === 'session/resume') {
    session = m.params.sessionId;
    send({ id: m.id, result: { sessionId: session } });
  } else if (m.method === 'session/set_mode') {
    send({ id: m.id, result: {} });
  } else if (m.method === 'session/set_config_option') {
    const configId = m.params.configId ?? m.params.id;
    const valid = configOptions.some(
      (o) => o.id === configId && o.options.some((v) => v.value === m.params.value),
    );
    if (valid) {
      logConfig(configId, m.params.value);
      send({ id: m.id, result: { configOptions } });
    } else send({ id: m.id, error: { code: -32602, message: 'invalid config option' } });
  } else if (m.method === 'session/set_model') {
    appendFileSync(
      join(process.cwd(), 'acp-model-log.jsonl'),
      JSON.stringify({ modelId: m.params.modelId }) + '\n',
    );
    send({ id: m.id, result: {} });
  } else if (m.method === 'session/prompt') {
    promptId = m.id;
    const text = m.params.prompt?.[0]?.text ?? '';
    if (text.includes('slow')) {
      // Hangs until cancel: no permission request, no completion.
      slowTimer = setTimeout(() => {}, 60000);
    } else {
      setTimeout(() => runTurn(), 50);
    }
  } else if (m.method === 'session/cancel') {
    if (slowTimer) clearTimeout(slowTimer);
    if (promptId !== null) {
      send({ id: promptId, result: { stopReason: 'cancelled' } });
      promptId = null;
    }
  }
});
