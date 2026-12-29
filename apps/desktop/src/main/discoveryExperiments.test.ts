import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runDiscoveryExperiment } from './discoveryExperiments.js';

const roots: string[] = [];
async function root(runId: string): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'kovan-experiment-test-'));
  roots.push(base);
  return join(base, runId);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const b64 = (text: string) => Buffer.from(text).toString('base64');
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

describe('scratch discovery experiment execution', () => {
  it('materializes inputs, executes the explicit command, and captures changed files', async () => {
    const dir = await root('run-1');
    const execution = runDiscoveryExperiment({
      root: dir,
      command: 'mkdir -p nested && cat input.txt > nested/output.txt && printf changed > input.txt',
      inputFiles: [{ path: 'input.txt', contentBase64: b64('one\n') }],
    });
    const result = await execution.promise;
    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    expect(await readFile(join(dir, 'input.txt'), 'utf8')).toBe('changed');
    // The unchanged original input is not duplicated as an output merely because it exists.
    const output = result.artifacts.find((artifact) => artifact.path === 'nested/output.txt');
    expect(output).toMatchObject({
      sizeBytes: 4,
      sha256: digest('one\n'),
      omitted: false,
    });
    expect(Buffer.from(output!.contentBase64!, 'base64').toString()).toBe('one\n');
    const changedInput = result.artifacts.find((artifact) => artifact.path === 'input.txt');
    expect(changedInput).toMatchObject({ sha256: digest('changed'), omitted: false });
  });

  it('captures stdout and stderr with a failing exit status truthfully', async () => {
    const execution = runDiscoveryExperiment({
      root: await root('run-2'),
      command: 'printf out; printf err >&2; exit 7',
      inputFiles: [],
    });
    const result = await execution.promise;
    expect(result.exitCode).toBe(7);
    expect(result.log).toContain('out');
    expect(result.log).toContain('err');
    expect(result.artifacts).toEqual([]);
  });

  it('rejects unsafe input paths before executing the command', async () => {
    const execution = runDiscoveryExperiment({
      root: await root('run-3'),
      command: 'printf should-not-run > ran.txt',
      inputFiles: [{ path: '../escape.txt', contentBase64: b64('bad') }],
    });
    await expect(execution.promise).rejects.toThrow('Unsafe experiment path');
  });

  it('cancels a running shell command', async () => {
    const execution = runDiscoveryExperiment({
      root: await root('run-4'),
      command: 'sleep 30',
      inputFiles: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    execution.cancel();
    const result = await execution.promise;
    expect(result.exitCode).toBeNull();
    expect(result.error).toBe('cancelled');
  }, 10_000);
});
