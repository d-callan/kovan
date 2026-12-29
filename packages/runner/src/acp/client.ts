import type { ChildProcess } from 'node:child_process';
import { runJsonLines } from '../claude/process.js';

type Json = Record<string, unknown>;

/**
 * A hand-rolled Agent Client Protocol connection: newline-delimited JSON-RPC 2.0 over stdio
 * (spike 0c verified the framing; the official SDK was evaluated and the hand-rolled client
 * chosen — the surface is small, it matches CodexAppServerRunner's existing discipline, and it
 * avoids a dependency whose vendor-extension tolerance we would have to verify).
 *
 * One connection is one agent child process (`agy acp`, `devin acp`). The client (Kovan) drives:
 * requests get correlated responses; server→client requests (permission prompts) go to the
 * handler registered with `onServerRequest`; notifications go to `onNotification`.
 */
export class AcpConnection {
  readonly child: ChildProcess;
  /** Resolves with an error message unless the process exits cleanly. */
  readonly exited: Promise<string | undefined>;
  private next = 0;
  private readonly calls = new Map<
    number,
    { resolve: (r: Json) => void; reject: (e: Error) => void }
  >();
  private notifyHandler: (method: string, params: Json) => void = () => undefined;
  private requestHandler: (method: string, params: Json) => Promise<unknown> = () => {
    throw new Error('no server-request handler');
  };
  private dead = false;

  constructor(
    binary: string,
    args: string[],
    options: {
      cwd: string;
      pathEnv: string;
      /** Shown in spawn-error messages. */
      name: string;
      env?: Record<string, string>;
    },
  ) {
    const run = runJsonLines(
      binary,
      args,
      {
        cwd: options.cwd,
        pathEnv: options.pathEnv,
        name: options.name,
        input: true,
        env: options.env ?? {},
      },
      (m) => void this.dispatch(m as Json),
    );
    this.child = run.child;
    // Writes into a dying stdin must not take the app down with an unhandled error.
    this.child.stdin?.on('error', () => undefined);
    this.exited = run.done.then((error) => {
      this.dead = true;
      const failure = new Error(error ?? `${options.name} exited`);
      for (const call of this.calls.values()) call.reject(failure);
      this.calls.clear();
      return error;
    });
  }

  onNotification(handler: (method: string, params: Json) => void): void {
    this.notifyHandler = handler;
  }

  /** Server→client requests (session/request_permission…). Throwing answers with a JSON-RPC error. */
  onServerRequest(handler: (method: string, params: Json) => Promise<unknown>): void {
    this.requestHandler = handler;
  }

  /** A JSON-RPC request; resolves with the result, rejects with the error's message. */
  request(method: string, params: Json): Promise<Json> {
    const id = ++this.next;
    return new Promise<Json>((resolve, reject) => {
      if (this.dead || !this.child.stdin?.writable) return reject(new Error('agent exited'));
      this.calls.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  /** A JSON-RPC notification: no id, no answer. */
  notify(method: string, params: Json): void {
    if (this.dead || !this.child.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private write(message: Json): void {
    if (this.dead || !this.child.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private dispatch(m: Json): void {
    const id = m['id'];
    const method = typeof m['method'] === 'string' ? m['method'] : null;
    // A response to one of our requests: an id and no method.
    if (typeof id === 'number' && !method) {
      const call = this.calls.get(id);
      this.calls.delete(id);
      if (!call) return;
      const error = m['error'] as { message?: string } | undefined;
      if (error) call.reject(new Error(error.message ?? 'agent error'));
      else call.resolve((m['result'] ?? {}) as Json);
      return;
    }
    if (!method) return;
    const params = (m['params'] ?? {}) as Json;
    // A server→client request (an id AND a method): answer it, or the agent stays paused.
    if (id !== undefined) {
      void this.requestHandler(method, params).then(
        (result) => this.write({ jsonrpc: '2.0', id, result: result ?? {} }),
        (error: Error) =>
          this.write({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: error.message || 'client error' },
          }),
      );
      return;
    }
    this.notifyHandler(method, params);
  }
}
