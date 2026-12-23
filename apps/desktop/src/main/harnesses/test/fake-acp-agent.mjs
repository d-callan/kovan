#!/usr/bin/env node
// A stand-in for `agy acp` / `devin acp`: newline-delimited JSON-RPC (ACP) on stdio. It opens a
// session, and on prompt streams one text chunk, starts a shell-looking tool call that it asks
// permission for (waiting on the client's answer), finishes the tool per the answer, then
// resolves the prompt with usage. A prompt whose text contains "slow" hangs until cancelled, so
// the cancel path can be tested.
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
      },
    });
  } else if (m.method === 'session/load' || m.method === 'session/resume') {
    session = m.params.sessionId;
    send({ id: m.id, result: { sessionId: session } });
  } else if (m.method === 'session/set_mode') {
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
