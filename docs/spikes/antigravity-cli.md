# Spike: Antigravity CLI capabilities for Kovan integration

Date: 2026-12-22 docs; **runtime verification 2026-12-23 against agy 1.6.2, signed in via Google OAuth**. Raw transcripts in `docs/spikes/transcripts/agy-acp-*.jsonl` (format: `{dir: in|out, ts, msg}` per line, driven by a newline-delimited JSON-RPC probe). Everything in the RUNTIME-VERIFIED section was observed on the real binary.

## RUNTIME-VERIFIED (`agy acp`, v1.6.2)

- **Handshake**: `initialize` → `protocolVersion: 1`. Capabilities: `loadSession`, prompt image/audio/embeddedContext, session capabilities **resume, close, load, list, additionalDirectories, fork** — the full set. `mcpCapabilities.http`. Rich `_meta.antigravity` extension block including **`systemPrompt: {append: true}`** (the coordination-prompt injection path does NOT need first-message prepending for agy!) and per-turn usage reporting.
- **`session/new` returns the live model catalog**: `models.availableModels` (8 entries: gemini-helium-{low,medium,high,xhigh}, gemini-4-hydrogen-{low,medium,high,xhigh}) + `currentModelId`. Kovan should populate the model picker from this at session creation — no hardcoding, no separate `agy models` call.
- **Modes in `session/new`**: `default`, `accept-edits`, `auto`, `plan` with `currentModeId`. `session/set_mode {modeId: "plan"}` accepted with empty `{}` result. Perfect 1:1 mapping to Kovan's plan/request/allow/full.
- **`configOptions`** in session/new expose `model`, `thought_level`, `mode` as select pickers — matches docs.
- **Turn lifecycle**: prompt → notifications `available_commands_update` (slash command list), `usage_update` (context window `used`/`size` = 1048576, plus `_meta.antigravity.turnUsage` with full input/output/cached/thought token counts), `session_info_update` (auto-generated title), then streamed `agent_thought_chunk`/`agent_message_chunk` content, `tool_call`/`tool_call_update` for tools. `session/prompt` resolves with **`stopReason` + complete usage object** (`inputTokens`, `outputTokens`, `cachedReadTokens`, `thoughtTokens`, `totalTokens`).
- **tool_call shape**: `{toolCallId, name, args, status, kind: "edit"|"execute", title, locations: [{path}], rawInput}`; `tool_call_update` adds `rawOutput` and `content` (diff blocks for edits). Names observed: `write_file`, `read_file`, `run_command`, `call_mcp_tool`. Note args use PascalCase keys (`Path`, `Content`, `CommandLine`, `WaitMsBeforeAsync`, `toolSummary`) — the human summary builder can use `title` + `locations` instead.
- **Permissions**: `session/request_permission` IS a server→client request, carrying the full `toolCall` object. Observed for `run_command` in default mode; answering with a selected allow option let the command execute. **Write mediation: RESOLVED 2026-12-23 by full matrix probe (`agy-r9-*.jsonl`, 6 cells) — `write_file` NEVER produces a permission request in any tested configuration.** Cells: (fs capability on/off) x (default/accept-edits/auto) x (in-workspace/out-of-workspace target) — zero permission requests in ALL cells, file written in all cells. Notably the agent used its own `write_file` tool even when client fs caps were advertised (`fs/write_text_file` never invoked), so the fs-capability question is moot for mediation: advertising changes nothing. Caveat on generalization: the probe machine has NO agy settings.json (no user permission rules), so this is out-of-box behavior; `permissions.allow/deny/ask` rules in settings.json can presumably tighten it, but Kovan cannot rely on user config for its supervision story. **Consequence: agy approval cards cover shell commands only — file writes are unsupervised in every mode, including default. This mirrors devin's accept-edits gap exactly, so both ACP harnesses share one uniform v1 approval story: shell/network mediated, writes free.**
- **Cancel**: `session/cancel` notification → prompt resolves `stopReason: "cancelled"` **with usage** within a second or two. Exactly what `stop()` needs.
- **Steering verdict: NO mid-turn interjection.** A `session/prompt` sent mid-turn was accepted by the transport but **queued as a separate subsequent turn** — the original turn ran to completion (`stopReason end_turn`), then the steer ran as its own turn. So `agy acp` steering = Kovan's existing degrade path (queue for next turn); do NOT advertise steer support. This matches the stream-json docs behavior.
- **Session continuity**: both `session/load` and `session/resume` accepted a live session id and returned full session state (models/modes/configOptions). Session ids are UUIDs.
- **MCP servers honored**: a stdio server passed in `session/new` `mcpServers` was registered and the agent invoked it (`call_mcp_tool` → correct round-trip). Session-scoped injection confirmed — the ToolBridge coordination path works natively.
- **Auth probe**: `agy login --status` exits 0 when signed in, prints "Signed in as <email> (Google OAuth)"; prints error + nonzero behavior when not (verify exact exit code in implementation — the probe wrapper masked it).
- **Account isolation WORKS via `$HOME` redirection**: with `HOME=/tmp/fakehome` agy reports not signed in. Multi-account profiles can use per-account HOME overrides like the existing CLAUDE_CONFIG_DIR/CODEX_HOME mechanism, with the caveat that `$HOME` is broader (affects everything the child does — acceptable for a spawned agent process, and it's what the account dirs are for).

Remaining unverified (minor): exact behavior of `session/list`, fork semantics in practice, error shape when prompting without auth. (Write-prompt question resolved by the matrix probe — see Permissions above.)

## The headline finding: `agy acp` exists

Antigravity is itself an **ACP server** (`agy acp`, documented at `/docs/cli/acp` and `/docs/ide/extensions/acp`). This changes the integration shape entirely — see the implementation plan. The ACP server supports, per docs:

- Session management: load, resume, list, **fork**, close. `session/fork` copies a conversation without replaying history. Unknown session id → JSON-RPC error `-32002` (`Session not found: <id>`).
- Session options exposed as pickers: `model`, `thought_level` (None/Low/Medium/High/Extra/Max), `mode` — also changeable mid-session via `session/set_mode`.
- **Modes: `default`, `accept-edits`, `auto`, `plan`** — a near-perfect map onto Kovan's `request`/`allow`/`full`/`plan` permission modes. `plan` exists natively (no prompt-emulation needed, unlike Codex).
- Permissions: the client receives permission requests with Allow/Deny options — i.e. standard ACP `session/request_permission`, mediated interactively. CLI `permissions.allow/deny/ask` rules in settings.json still apply underneath.
- **Accepts editor-configured MCP servers** (stdio and Streamable HTTP) in both default single-process mode and `--process-per-session` mode, scoped per-session, lazily loaded. This is the coordination-tools injection path — solved by the protocol.
- Hooks run from `.agents/hooks.json` (workspace) and `~/.gemini/config/hooks.json` (global).
- Auth: reuses cached CLI credentials; `agy acp --login` authenticates a personal Google account headlessly-ish.
- `[RUNTIME]` Which `session/update` variants agy emits, whether mid-turn `session/prompt` is accepted (steering), usage/cost reporting, exact behavior on `session/cancel`.

## Headless stream-json format (fallback/reference)

`agy -p --output-format stream-json` emits NDJSON, one object per line, `event` field discriminates:

```jsonl
{"event":"init","conversation_id":"c3b66b04-...","init":{"cwd":"/home/user/project","tools":["ask_permission","run_command","write_to_file","..."],"permission_mode":"request-review"}}
{"event":"step_update","step_update":{"conversation_id":"...","step_index":0,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"...","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"apple"}}
{"event":"step_update","step_update":{"conversation_id":"...","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"\n","duration_seconds":1.17,"usage":{"input_tokens":30384,"output_tokens":4,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":30388}}}
{"event":"result","result":{"conversation_id":"...","status":"SUCCESS","response":"apple\n","duration_seconds":1.43,"num_turns":1,"usage":{...cumulative...}}}
```

Facts:

- `init` once per process; `step_update` per step (`step_type`: `user_input`, `agent_response`, `checkpoint`, others undocumented **[RUNTIME]**); one `result` per turn. `status`: SUCCESS / ERROR (+`error` field) / CANCELED (SIGINT) / INTERRUPTED / INVALID / WAITING / RUNNING.
- `text_delta` fragments concatenate across ACTIVE/DONE steps of `agent_response`. Usage in `result` is **cumulative across the session**; per-turn deltas must be computed by subtraction.
- **`--input-format stream-json` gives multi-turn in one process**: stdin lines `{"event":"user","message":{"content":"..."}}` (string or text blocks; ONLY text blocks supported). Requires `--output-format stream-json`. Close stdin to end the session cleanly; the final in-flight turn still completes.
- **Steering is NOT supported in this mode**: docs instruct waiting for the `result` event before writing the next prompt. Whether a mid-turn user message errors, queues, or interleaves is undocumented → **[RUNTIME]** test before relying; assume unsupported.
- Headless permissions are **soft-denied**: no interactive approval exists; actions needing approval are skipped with a stderr notice and the run exits 0. This makes stream-json headless fundamentally unable to deliver Kovan approval cards → another reason ACP is the right integration path.
- Resume across processes: `--continue`/`-c` (most recent) or `--conversation <id>`.
- Slash commands answered by the CLI itself (`/model`, `/usage`) are unavailable in stream-input sessions.
- Unknown input event names are skipped with a stderr warning (forward-compat); malformed input terminates the session.

## Models, auth, config

- `agy models` lists slugs — the catalog is dynamic (gemini-* slugs, changes over time). `CLI_MODELS` for antigravity should be `['default']` plus optionally a runtime query, or just `default`. `--model`, `--effort` (low/medium/high/xhigh/max depending on model), `--agent` flags exist.
- Auth: `agy login` (browser), `agy login --status` exits 0/1 — use as the `signedIn()` probe. Headless uses cached credentials; unauthenticated non-interactive run exits with `authentication required` rather than hanging. **[RUNTIME]** confirm `agy login --status` output/exit behavior.
- Config lives in `~/.gemini/antigravity-cli/settings.json` — note the shared `~/.gemini` prefix with other Google tooling. `--settings '<json>'` overrides settings per-run as a JSON string. **`agy mcp add/remove/list/enable/disable` manages MCP servers.**
- Account isolation: no documented config-dir env var analogous to `CLAUDE_CONFIG_DIR`. **[RUNTIME]** investigate whether `$HOME` redirection or an env var isolates credentials+settings; if not, v1 supports only the machine's own sign-in (the `home` account).

## Other flags worth knowing

`--print-timeout 15m`, `--sandbox` (v1.4.4+), `--dangerously-skip-permissions` (never use — Kovan mediates), `--add-dir`, `--disable-slash-commands`, `--log-file`, `--mode` (accept-edits/auto/plan/default), `agy usage --json` (machine-readable quota, v1.5.22+), `agy conversations list/clean/compact`.
