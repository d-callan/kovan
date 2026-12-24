import { execFile } from 'node:child_process';
import type { ExternalHarness } from '../../shared/agent.js';

export interface HarnessModelChoice {
  id: string;
  label: string;
}

type Json = Record<string, unknown>;

function pushChoice(
  out: HarnessModelChoice[],
  seen: Set<string>,
  id: unknown,
  label: unknown,
): void {
  if (typeof id !== 'string' || !id.trim() || seen.has(id)) return;
  seen.add(id);
  out.push({ id, label: typeof label === 'string' && label.trim() ? label : id });
}

/** Reads `devin models list --format json`: families contain the selectable variants. */
export function parseDevinModels(stdout: string): HarnessModelChoice[] {
  const data = JSON.parse(stdout) as Json;
  const rawFamilies = Array.isArray(data) ? data : (data['families'] ?? data['models']);
  const families = (Array.isArray(rawFamilies) ? rawFamilies : []) as Json[];
  const out: HarnessModelChoice[] = [];
  const seen = new Set<string>();
  for (const family of families) {
    // The family itself is selectable too: it follows that family's newest model, while the
    // variants underneath pin one exact revision/effort.
    pushChoice(
      out,
      seen,
      family['slug'] ??
        family['family_uid'] ??
        family['familyUid'] ??
        family['id'] ??
        family['value'],
      family['family_label'] ?? family['familyLabel'] ?? family['label'] ?? family['name'],
    );
    const variants = family['variants'];
    if (!Array.isArray(variants)) continue;
    for (const variant of variants as Json[]) {
      pushChoice(
        out,
        seen,
        variant['model_uid'] ??
          variant['modelUid'] ??
          variant['id'] ??
          variant['value'] ??
          variant['slug'],
        variant['label'] ?? variant['name'],
      );
    }
  }
  return out;
}

/** Reads `agy --output-format json models` (command.data.models), with a line-oriented fallback. */
export function parseAntigravityModels(stdout: string): HarnessModelChoice[] {
  const out: HarnessModelChoice[] = [];
  const seen = new Set<string>();
  try {
    const data = JSON.parse(stdout) as Json;
    const command = (data['command'] ?? {}) as Json;
    const inner = (command['data'] ?? data['data'] ?? data) as Json;
    const rawModels = Array.isArray(inner) ? inner : inner['models'];
    const models = (Array.isArray(rawModels) ? rawModels : []) as Json[];
    for (const model of models)
      pushChoice(
        out,
        seen,
        model['id'] ?? model['modelId'] ?? model['value'],
        model['label'] ?? model['name'],
      );
    if (out.length) return out;
  } catch {
    // Older agy versions print one slug a line; those slugs are still what --model accepts.
  }
  for (const line of stdout.split('\n')) {
    const clean = line.trim();
    if (!clean || /^(available models|models|id)\b/i.test(clean)) continue;
    const [id, ...rest] = clean.split(/\s{2,}|\t/);
    if (id && /^[a-z0-9][a-z0-9._-]*$/i.test(id) && /[a-z]/i.test(id))
      pushChoice(out, seen, id, rest.join(' ') || id);
  }
  return out;
}

function run(binary: string, args: string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      binary,
      args,
      { env: { ...process.env, ...env }, timeout: 25_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) =>
        error
          ? reject(new Error(stderr.trim() || stdout.trim() || error.message))
          : resolve(stdout),
    ),
  );
}

const cache = new Map<string, { at: number; models: HarnessModelChoice[] }>();
const MAX_AGE = 5 * 60_000;

/** The CLI's live model catalog as one of the person's accounts; throws when it can't be read. */
export async function listHarnessModels(
  harness: ExternalHarness,
  binary: string,
  env: Record<string, string>,
): Promise<HarnessModelChoice[]> {
  if (harness === 'claude-code' || harness === 'codex') return [];
  const key = `${harness}\0${binary}\0${JSON.stringify(env)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < MAX_AGE) return hit.models;
  const stdout = await run(
    binary,
    harness === 'devin'
      ? ['models', 'list', '--format', 'json']
      : ['--output-format', 'json', 'models'],
    env,
  );
  const models = harness === 'devin' ? parseDevinModels(stdout) : parseAntigravityModels(stdout);
  cache.set(key, { at: Date.now(), models });
  return models;
}

/** Test hook: catalog errors must not make a later success invisible. */
export function forgetHarnessModels(): void {
  cache.clear();
}
