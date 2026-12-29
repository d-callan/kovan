import type { AgentEvent } from '@kovan/harness';
import { maskSecrets } from '@kovan/mcp-client';

type Json = Record<string, unknown>;

/** ACP tool kinds to Kovan tool names; anything else shows as the kind itself. */
const KIND_NAME: Record<string, string> = {
  execute: 'shell',
  edit: 'edit_file',
  read: 'read_file',
  search: 'search',
  fetch: 'fetch',
  think: 'think',
};

/** Token counts out of either harness's usage object (same field names in both, spike-verified). */
function tokenUsage(usage: Json): {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
} {
  return {
    promptTokens: (usage['inputTokens'] as number) ?? 0,
    completionTokens: (usage['outputTokens'] as number) ?? 0,
    cachedTokens: (usage['cachedReadTokens'] as number) ?? 0,
    reasoningTokens: (usage['thoughtTokens'] as number) ?? 0,
  };
}

/**
 * Turns ACP `session/update` notifications into Kovan agent events, for either ACP harness
 * (spike-verified shapes: agy uses PascalCase rawInput, devin snake_case — so summaries are
 * built from `title`, `locations` and `content` only, never from rawInput keys). The runner owns
 * the turn lifecycle: it calls `push` per notification, `usage` when the prompt resolves, and
 * `finish` exactly once per exit path.
 */
export class AcpUpdateTranslator {
  private started = false;
  private ended = false;
  private readonly open = new Set<string>();

  constructor(
    private readonly turnId: string,
    private readonly root: string,
    private readonly model: string,
    private readonly emit: (event: AgentEvent) => void,
  ) {}

  get finished(): boolean {
    return this.ended;
  }

  private relative(path: string): string {
    return this.root && path.startsWith(`${this.root}/`) ? path.slice(this.root.length + 1) : path;
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    this.emit({ type: 'turn_start', turnId: this.turnId, model: this.model });
  }

  private toolStart(update: Json): void {
    const id = String(update['toolCallId'] ?? '');
    if (!id || this.open.has(id)) return;
    const kind = String(update['kind'] ?? 'other');
    const title = String(update['title'] ?? '');
    // MCP calls: devin names the underlying tool in vendor metadata, agy in rawInput; the title
    // ("Use tool x" / a tool summary) is the honest fallback either way.
    const meta = (update['_meta'] ?? {}) as Json;
    const inference = ((meta['cognition.ai'] ?? meta['cognition'] ?? {}) as Json)[
      'inferenceToolName'
    ];
    const name =
      typeof inference === 'string' && inference
        ? inference
        : (KIND_NAME[kind] ?? (kind || 'external'));
    const locations = (update['locations'] ?? []) as { path?: string }[];
    const firstPath = locations.find((l) => l?.path)?.path;
    const summary =
      title ||
      (firstPath ? `${KIND_NAME[kind] ?? kind} ${this.relative(firstPath)}` : `Used ${name}`);
    this.open.add(id);
    this.emit({
      type: 'tool_start',
      id,
      name,
      summary,
      // Shown to the team and the phone: secret-looking values hidden.
      args: maskSecrets({ ...((update['rawInput'] ?? {}) as Json) }) as Record<string, unknown>,
      ...(firstPath ? { path: this.relative(firstPath) } : {}),
    } as AgentEvent);
  }

  private toolEnd(update: Json): void {
    const id = String(update['toolCallId'] ?? '');
    if (!id) return;
    if (!this.open.has(id)) this.toolStart(update);
    if (!this.open.delete(id)) return;
    const status = String(update['status'] ?? '');
    const parts: string[] = [];
    for (const block of (update['content'] ?? []) as Json[]) {
      if (block['type'] === 'diff' && typeof block['path'] === 'string')
        parts.push(`diff ${this.relative(block['path'])}`);
      else if (block['type'] === 'content') {
        const inner = (block['content'] ?? {}) as Json;
        if (typeof inner['text'] === 'string') parts.push(inner['text']);
      } else if (typeof block['text'] === 'string') parts.push(block['text']);
    }
    const raw = (update['rawOutput'] ?? {}) as Json;
    if (!parts.length && typeof raw['output'] === 'string') parts.push(raw['output']);
    if (!parts.length && typeof raw['formatted_output'] === 'string')
      parts.push(raw['formatted_output']);
    this.emit({
      type: 'tool_end',
      id,
      ok: status !== 'failed',
      output: parts.join('\n').slice(0, 4000),
    });
  }

  /** One `session/update` notification's update object. Unknown variants are skipped by design. */
  push(update: Json): void {
    if (this.ended) return;
    const kind = update['sessionUpdate'];
    switch (kind) {
      case 'agent_message_chunk': {
        this.start();
        const text = ((update['content'] ?? {}) as Json)['text'];
        if (typeof text === 'string' && text) this.emit({ type: 'text', text });
        return;
      }
      case 'agent_thought_chunk': {
        this.start();
        const text = ((update['content'] ?? {}) as Json)['text'];
        if (typeof text === 'string' && text) this.emit({ type: 'reasoning', text });
        return;
      }
      case 'tool_call':
        this.start();
        this.toolStart(update);
        return;
      case 'tool_call_update': {
        this.start();
        const status = String(update['status'] ?? '');
        if (status === 'completed' || status === 'failed') this.toolEnd(update);
        return;
      }
      // plan, usage_update, config_option_update, session_info_update, available_commands_update,
      // current_mode_update, user_message_chunk, vendor extensions: not lane events in v1.
      default:
        return;
    }
  }

  /** The prompt response's usage object: both harnesses carry complete counts there (spikes). */
  usage(usage: Json): void {
    if (this.ended) return;
    const tokens = tokenUsage(usage);
    if (!tokens.promptTokens && !tokens.completionTokens) return;
    this.emit({
      type: 'usage',
      model: this.model,
      kind: 'model',
      // Both harnesses bill the person's own account/plan and report tokens only, not cost.
      estimated: false,
      usage: { ...tokens, cost: null },
    });
  }

  /** Exactly-once turn end; anything still open is closed first so no tool spins forever. */
  finish(reason: 'done' | 'stopped' | 'error', error?: string): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.started) this.start();
    for (const id of this.open) this.emit({ type: 'tool_end', id, ok: false, output: '' });
    this.open.clear();
    this.emit({
      type: 'turn_end',
      turnId: this.turnId,
      reason,
      cost: 0,
      ...(error ? { error } : {}),
    });
  }
}
