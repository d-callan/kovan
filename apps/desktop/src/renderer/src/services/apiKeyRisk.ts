import type { ApiKeyScope } from '@kovan/shared';

/**
 * Scopes that make a key a remote-control credential: they can start work that runs
 * code on machines (dispatch), steer or restart it while it runs (control), or be the
 * machine that executes assigned instructions and pushes results (machine). A key with
 * only `read` can never cause execution.
 */
export const EXECUTION_SCOPES: readonly ApiKeyScope[] = ['dispatch', 'control', 'machine'];

/** The execution-capable scopes among these, in canonical order. */
export function executionScopesOf(scopes: readonly ApiKeyScope[]): ApiKeyScope[] {
  return EXECUTION_SCOPES.filter((s) => scopes.includes(s));
}

/** Whether a key with these scopes can drive or perform code execution on machines. */
export function canExecute(scopes: readonly ApiKeyScope[]): boolean {
  return scopes.some((s) => EXECUTION_SCOPES.includes(s));
}
