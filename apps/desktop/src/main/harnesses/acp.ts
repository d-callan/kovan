import type { AgentEvent, PermissionMode } from '@kovan/harness';
import { git } from '@kovan/git-engine';
import type { ExternalRunner } from '@kovan/runner';
import { AcpConnection, AcpUpdateTranslator, stopGroup, type McpServerSpec } from '@kovan/runner';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { KOVAN_APPEND_PROMPT } from './claudeCode.js';

type Json = Record<string, unknown>;

/** What differs between the two ACP harnesses, spike-verified (docs/spikes/). */
export interface AcpHarnessSpec {
  /** Label prefix for model strings in events ("devin · default"). */
  label: 'antigravity' | 'devin';
  /**
   * How Kovan's coordination bridge reaches the agent. agy honors session-scoped injection
   * (probe round-tripped); devin's is broken server-side in v2026.5.26 — the verified
   * workaround is a project-local config file in the lane root (`.devin/config.local.json`).
   */
  mcpInjection: 'session' | 'devin-config';
  /** agy: `session/resume` (no history replay). devin: only `session/load` exists. */
  resumeMethod: 'resume' | 'load';
  /** agy advertises `session/close`; devin has none in this version — just kill. */
  closeOnExit: boolean;
  /** Whether `acp --model <id>` is a verified launch flag (devin yes; agy uses session config). */
  launchModelFlag: boolean;
}

export const AGY_SPEC: AcpHarnessSpec = {
  label: 'antigravity',
  mcpInjection: 'session',
  resumeMethod: 'resume',
  closeOnExit: true,
  launchModelFlag: false,
};

/**
 * Harnesses that can resume a persistent session — the plan-mode eligibility rule.
 * Conservative by omission: a harness not listed here does not play in plan mode until
 * its resume support is verified, exactly the project's settled constraint.
 */
export const HARNESS_RESUME: Record<string, boolean> = {
  antigravity: true,
  devin: true,
};

export const DEVIN_SPEC: AcpHarnessSpec = {
  label: 'devin',
  mcpInjection: 'devin-config',
  resumeMethod: 'load',
  closeOnExit: false,
  launchModelFlag: true,
};

/** Kovan's permission modes as ACP mode ids, identical for both harnesses after the spikes. */
const MODE_MAP: Record<PermissionMode, string> = {
  plan: 'plan',
  // No executing mode mediates file writes in either harness (matrix-probed); accept-edits is
  // the honest executing default — shell/network actions still raise cards.
  request: 'accept-edits',
  allow: 'accept-edits',
  // 'auto' is agy's most autonomous mode; devin's nearest is accept-edits — NEVER bypass.
  full: 'auto',
};

const DEVIN_MODE_MAP: Record<PermissionMode, string> = {
  plan: 'plan',
  request: 'accept-edits',
  allow: 'accept-edits',
  full: 'accept-edits',
};

export interface AcpRunnerOptions {
  binary: string;
  root: string;
  model: string;
  mode: PermissionMode;
  /** The harness constant: AGY_SPEC or DEVIN_SPEC. */
  spec: AcpHarnessSpec;
  /** Kovan's coordination bridge as a stdio MCP server spec. */
  mcpServer: McpServerSpec;
  /** The agent's own ACP session, so later turns continue the same conversation. */
  sessionId: string | null;
  onSession: (sessionId: string) => void;
  /**
   * Raises the lane's approval card and waits for the person (AgentManager.approvalFromAgent).
   * Arguments mirror the Claude path: tool name, its input, the tool call id.
   */
  approve: (toolName: string, input: Json, toolUseId: string | null) => Promise<boolean>;
  onEvent: (event: AgentEvent) => void;
  pathEnv: string;
  env?: Record<string, string>;
}

/**
 * Runs an ACP agent (`agy acp` / `devin acp`) as one persistent child per lane conversation,
 * one ACP session inside it. Mid-turn steering does not exist over ACP in either harness
 * (spike-verified queueing), so `steer` is deliberately absent: Kovan's queue-for-next-turn
 * path applies.
 */
export class AcpRunner implements ExternalRunner {
  private conn: AcpConnection | null = null;
  private session: string | null = null;
  private turnInFlight = false;
  private stopped = false;
  private translator: AcpUpdateTranslator | null = null;
  /** Whether this session was freshly created (vs resumed): the first prompt gets the coordination prepend. */
  private fresh = true;
  private readonly modeOf: Record<PermissionMode, string>;
  private legacyModels = new Set<string>();
  private modelConfigId: string | null = null;
  private modelValues: string[] = [];
  private thoughtConfigId: string | null = null;
  private thoughtValues: string[] = [];
  private restartForModel = false;

  constructor(private options: AcpRunnerOptions) {
    this.modeOf = options.spec.label === 'devin' ? DEVIN_MODE_MAP : MODE_MAP;
  }

  get running(): boolean {
    return this.turnInFlight;
  }

  configure(patch: { model?: string; mode?: PermissionMode }): void {
    const modelChanged = patch.model !== undefined && patch.model !== this.options.model;
    this.options = { ...this.options, ...patch };
    if (!this.conn || !this.session) return;
    if (patch.mode) {
      void this.conn
        .request('session/set_mode', { sessionId: this.session, modeId: this.modeOf[patch.mode] })
        .catch(() => undefined);
    }
    if (patch.model && modelChanged) {
      if (this.options.spec.launchModelFlag) {
        // devin's verified model control is a process launch flag. Keep the ACP session id,
        // recycle the idle process, and resume that session under the new model on the next turn.
        if (this.turnInFlight) this.restartForModel = true;
        else this.recycleProcessForModel();
      } else void this.applyModel(patch.model);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.conn && this.session) this.conn.notify('session/cancel', { sessionId: this.session });
    const conn = this.conn;
    setTimeout(() => stopGroup(conn?.child ?? null), 2000).unref();
  }

  private recycleProcessForModel(): void {
    if (!this.conn || !this.session) return;
    this.options = { ...this.options, sessionId: this.session };
    const conn = this.conn;
    this.conn = null;
    this.session = null;
    stopGroup(conn.child);
  }

  private readModelSurface(reply: Json | null): void {
    if (!reply) return;
    const models = (reply['models'] ?? {}) as Json;
    const available = (
      Array.isArray(models['availableModels']) ? models['availableModels'] : []
    ) as Json[];
    this.legacyModels = new Set(
      available
        .map((m) => m['modelId'] ?? m['id'])
        .filter((id): id is string => typeof id === 'string'),
    );
    const configOptions = (
      Array.isArray(reply['configOptions']) ? reply['configOptions'] : []
    ) as Json[];
    const option = (category: string): Json | undefined =>
      configOptions.find(
        (o) =>
          o['category'] === category ||
          o['id'] === category ||
          o['configId'] === category ||
          (category === 'thought_level' && (o['id'] === 'thought' || o['configId'] === 'thought')),
      );
    const values = (config: Json | undefined): string[] => {
      const raw = config?.['options'];
      const entries = ((Array.isArray(raw) ? raw : []) as unknown[]).flatMap((entry) => {
        const grouped = (entry as Json)['options'];
        return Array.isArray(grouped) ? grouped : [entry];
      });
      return entries
        .map((entry) =>
          typeof entry === 'string' ? entry : ((entry as Json)['value'] ?? (entry as Json)['id']),
        )
        .filter((value): value is string => typeof value === 'string');
    };
    const model = option('model');
    this.modelConfigId =
      (typeof model?.['configId'] === 'string' && model['configId']) ||
      (typeof model?.['id'] === 'string' && model['id']) ||
      null;
    this.modelValues = values(model);
    const thought = option('thought_level');
    this.thoughtConfigId =
      (typeof thought?.['configId'] === 'string' && thought['configId']) ||
      (typeof thought?.['id'] === 'string' && thought['id']) ||
      null;
    this.thoughtValues = values(thought);
  }

  private async setConfigOption(configId: string, value: string): Promise<void> {
    const conn = this.conn;
    const sessionId = this.session;
    if (!conn || !sessionId) return;
    try {
      await conn.request('session/set_config_option', { sessionId, configId, value });
    } catch {
      // The first implementations used `id` in the option object; tolerate that dialect too.
      await conn
        .request('session/set_config_option', { sessionId, id: configId, value })
        .catch(() => undefined);
    }
  }

  /**
   * Applies a picker id. ACP has two model surfaces: the legacy full-variant list
   * (`session/set_model`) and config selects. agy exposes `gemini-helium-high` as model
   * `gemini-helium` + thought level `high`; devin versions vary, and the verified launch-time
   * `--model` flag remains the fallback for a fresh process.
   */
  private async applyModel(model: string): Promise<void> {
    const conn = this.conn;
    const sessionId = this.session;
    if (!conn || !sessionId || !model || model === 'default') return;
    const direct = this.modelValues.includes(model) ? model : null;
    const split = direct
      ? null
      : [...this.modelValues]
          .sort((a, b) => b.length - a.length)
          .map((base) => ({
            base,
            thought: model.startsWith(`${base}-`) ? model.slice(base.length + 1) : '',
          }))
          .find((x) => x.thought && this.thoughtValues.includes(x.thought));
    if (this.modelConfigId && (direct || split)) {
      const base = direct ?? split!.base;
      await this.setConfigOption(this.modelConfigId, base);
      if (split && this.thoughtConfigId && this.thoughtValues.includes(split.thought))
        await this.setConfigOption(this.thoughtConfigId, split.thought);
      return;
    }
    if (this.legacyModels.has(model))
      await conn.request('session/set_model', { sessionId, modelId: model }).catch(() => undefined);
  }

  /** Devin's verified MCP workaround: the bridge registered in the lane root's local config. */
  private async writeDevinMcpConfig(): Promise<void> {
    const o = this.options;
    const dir = join(o.root, '.devin');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'config.local.json');
    // Never clobber a config the user wrote themselves: only write when it's missing or ours.
    const existing = await readFile(file, 'utf8').catch(() => null);
    if (existing && !existing.includes('kovan')) return;
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          kovan: {
            command: o.mcpServer.command,
            args: o.mcpServer.args,
            env: o.mcpServer.env,
            transport: 'stdio',
          },
        },
      }),
      { mode: 0o600 },
    );
    // Keep the lane's checkout clean: exclude it locally (never touching .gitignore). In a
    // worktree `.git` is a file, so ask git where the shared exclude file really is.
    const located = await git(o.root, ['rev-parse', '--git-path', 'info/exclude'])
      .then((out) => out.trim())
      .catch(() => '');
    const exclude = located
      ? isAbsolute(located)
        ? located
        : join(o.root, located)
      : join(o.root, '.git', 'info', 'exclude');
    const lines = await readFile(exclude, 'utf8').catch(() => '');
    if (!lines.includes('.devin/config.local.json')) {
      await mkdir(dirname(exclude), { recursive: true }).catch(() => undefined);
      await writeFile(exclude, `${lines.trimEnd()}\n.devin/config.local.json\n`).catch(
        () => undefined,
      );
    }
  }

  private async connect(): Promise<void> {
    const o = this.options;
    if (this.conn) return;
    if (o.spec.mcpInjection === 'devin-config') await this.writeDevinMcpConfig();
    const args = ['acp'];
    if (o.spec.launchModelFlag && o.model && o.model !== 'default') args.push('--model', o.model);
    const conn = new AcpConnection(o.binary, args, {
      cwd: o.root,
      pathEnv: o.pathEnv,
      name: o.spec.label,
      env: o.env ?? {},
    });
    this.conn = conn;
    conn.onNotification((method, params) => {
      if (method === 'session/update') {
        const update = (params['update'] ?? {}) as Json;
        this.translator?.push(update);
      }
    });
    conn.onServerRequest(async (method, params) => {
      if (method !== 'session/request_permission') throw new Error(`unhandled: ${method}`);
      return this.answerPermission(params);
    });
    conn.exited.then(() => {
      // Process death mid-turn: the in-flight prompt request rejects on its own; make sure
      // exactly one turn_end error is emitted even if it never arrives.
      if (this.translator && !this.translator.finished) {
        this.translator.finish('error', `${o.spec.label} exited mid-turn`);
        this.translator = null;
      }
      if (this.conn === conn) {
        this.conn = null;
        this.session = null;
      }
    });

    const init = await conn.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'kovan', title: 'Kovan', version: '1' },
      clientCapabilities: {
        // Deliberately NOT advertised (R9 verdict): agents ignore the fs pair anyway, and
        // mediation coverage is the product — one uniform policy for both harnesses.
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    void init;

    const resumeId = o.sessionId;
    let sessionId: string | null = null;
    if (resumeId) {
      const method = o.spec.resumeMethod === 'resume' ? 'session/resume' : 'session/load';
      const resumed = await conn
        .request(method, { sessionId: resumeId, cwd: o.root, mcpServers: [] })
        .catch(() => null);
      if (resumed && typeof resumed['sessionId'] === 'string') {
        sessionId = resumed['sessionId'];
        this.readModelSurface(resumed);
        this.fresh = false;
      }
    }
    if (!sessionId) {
      // agy honors session-scoped injection (probe-verified); devin's config is already on disk.
      const mcpServers =
        o.spec.mcpInjection === 'session'
          ? [
              {
                name: 'kovan',
                command: o.mcpServer.command,
                args: o.mcpServer.args,
                env: Object.entries(o.mcpServer.env).map(([name, value]) => ({ name, value })),
              },
            ]
          : [];
      const created = await conn.request('session/new', { cwd: o.root, mcpServers });
      if (typeof created['sessionId'] !== 'string')
        throw new Error(`${o.spec.label} opened no session`);
      sessionId = created['sessionId'];
      this.readModelSurface(created);
      this.fresh = true;
    }
    this.session = sessionId;
    if (sessionId !== o.sessionId) {
      this.options = { ...this.options, sessionId };
      o.onSession(sessionId!);
    }
    await conn
      .request('session/set_mode', { sessionId, modeId: this.modeOf[o.mode] })
      .catch(() => undefined);
    await this.applyModel(o.model);
  }

  /**
   * ACP permission options onto Kovan's yes/no card: yes picks the weakest allow, no the
   * weakest reject. `switch_bypass` is NEVER a candidate — accepting it flips the session into
   * unmediated execution (spike-verified devin option).
   */
  private pickOption(options: Json[], want: 'allow' | 'reject'): string | null {
    const usable = options.filter((o) => o['kind'] !== 'switch_bypass');
    const preferred = usable.find((o) => o['kind'] === `${want}_once`);
    if (preferred) return String(preferred['optionId']);
    const any = usable.find((o) => String(o['kind'] ?? '').startsWith(want));
    return any ? String(any['optionId']) : null;
  }

  private async answerPermission(params: Json): Promise<Json> {
    const toolCall = (params['toolCall'] ?? {}) as Json;
    const options = (params['options'] ?? []) as Json[];
    const title = String(toolCall['title'] ?? '');
    const name =
      ((((toolCall['_meta'] ?? {}) as Json)['cognition.ai'] as Json | undefined)?.[
        'inferenceToolName'
      ] as string | undefined) ??
      (typeof toolCall['kind'] === 'string' ? (toolCall['kind'] as string) : 'tool');
    const input = {
      ...(toolCall['rawInput'] as Json | undefined),
      ...(title ? { command: undefined, title } : {}),
    } as Json;
    // Shell commands read best as the command itself; everything else shows what the agent sent.
    const commandish =
      ((toolCall['rawInput'] ?? {}) as Json)['CommandLine'] ??
      ((toolCall['rawInput'] ?? {}) as Json)['command'];
    const approved = await this.options
      .approve(
        name === 'execute' ? 'Bash' : name,
        commandish ? { command: commandish } : { ...input, title },
        typeof toolCall['toolCallId'] === 'string' ? toolCall['toolCallId'] : null,
      )
      .catch(() => false);
    const optionId = this.pickOption(options, approved ? 'allow' : 'reject');
    if (!optionId) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId } };
  }

  async send(prompt: string): Promise<void> {
    if (this.turnInFlight) throw new Error(`${this.options.spec.label} is already working`);
    this.stopped = false;
    const o = this.options;
    try {
      await this.connect();
    } catch (error) {
      // Handshake or session setup never got going: still emit a well-formed failed turn.
      const failed = new AcpUpdateTranslator(randomUUID(), o.root, this.modelLabel(), o.onEvent);
      failed.finish('error', (error as Error).message);
      throw error;
    }
    const conn = this.conn!;
    const session = this.session!;
    const translator = new AcpUpdateTranslator(randomUUID(), o.root, this.modelLabel(), o.onEvent);
    this.translator = translator;
    this.turnInFlight = true;
    const text = this.fresh ? `${KOVAN_APPEND_PROMPT}\n\n${prompt}` : prompt;
    this.fresh = false;
    let stopReason = 'end_turn';
    let failure: string | null = null;
    try {
      const response = await conn.request('session/prompt', {
        sessionId: session,
        prompt: [{ type: 'text', text }],
      });
      stopReason = String(response['stopReason'] ?? 'end_turn');
      const usage = (response['usage'] ?? null) as Json | null;
      if (usage) translator.usage(usage);
    } catch (error) {
      failure = (error as Error).message;
    } finally {
      this.turnInFlight = false;
      if (this.translator === translator) this.translator = null;
      if (this.restartForModel) {
        this.restartForModel = false;
        this.recycleProcessForModel();
      }
    }
    if (this.stopped || stopReason === 'cancelled') translator.finish('stopped');
    else if (failure) translator.finish('error', failure);
    else if (stopReason === 'refusal' || stopReason.startsWith('max_'))
      translator.finish('error', `The agent stopped early (${stopReason})`);
    else translator.finish('done');
  }

  private modelLabel(): string {
    return `${this.options.spec.label} · ${this.options.model || 'default'}`;
  }

  /** Lane teardown / app quit: close politely where the harness has close, then kill the group. */
  dispose(): void {
    const conn = this.conn;
    if (conn && this.session && this.options.spec.closeOnExit)
      conn.notify('session/close', { sessionId: this.session });
    stopGroup(conn?.child ?? null);
    this.conn = null;
    this.session = null;
  }
}
