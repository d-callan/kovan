import { git } from '@kovan/git-engine';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publishExperimentWork } from './experimentPublish.js';

const branch = 'experiment/free-form-test';
let dir: string;
let remote: string;

const sh = (cwd: string, ...args: string[]) => git(cwd, args);

async function clone(name: string): Promise<string> {
  const path = join(dir, name);
  await sh(dir, 'clone', '-q', remote, path);
  await sh(path, 'config', 'user.email', `${name}@kovan.test`);
  await sh(path, 'config', 'user.name', name);
  return path;
}

async function remoteFile(path: string): Promise<string> {
  return git(remote, ['show', `${branch}:${path}`]);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kovan-experiment-publish-'));
  remote = join(dir, 'remote.git');
  await sh(dir, 'init', '-q', '--bare', remote);
  await sh(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const seed = await clone('seed');
  await writeFile(join(seed, 'README.md'), '# experiments\n');
  await sh(seed, 'add', '.');
  await sh(seed, 'commit', '-q', '-m', 'init');
  await sh(seed, 'push', '-q', 'origin', 'HEAD:main');
  await sh(seed, 'switch', '-q', '-c', branch);
  await writeFile(join(seed, 'shared.txt'), 'base\n');
  await sh(seed, 'add', '.');
  await sh(seed, 'commit', '-q', '-m', 'experiment base');
  await sh(seed, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
});

afterEach(() => rm(dir, { recursive: true, force: true }));

describe('experiment branch publication', () => {
  it('captures uncommitted output and publishes it to the stable experiment branch', async () => {
    const machine = await clone('machine');
    await sh(machine, 'switch', '-q', branch);
    await writeFile(join(machine, 'result.txt'), 'answer=42\n');

    const result = await publishExperimentWork(machine, branch);

    expect(result).toMatchObject({ ok: true, capturedWork: true, error: null });
    expect(await remoteFile('result.txt')).toBe('answer=42\n');
    expect((await sh(machine, 'status', '--short')).trim()).toBe('');
    expect((await sh(machine, 'rev-parse', 'HEAD')).trim()).toBe(result.commit);
  });

  it('merges another machine’s experiment output instead of overwriting it', async () => {
    const first = await clone('first');
    const second = await clone('second');
    await sh(first, 'switch', '-q', branch);
    await sh(second, 'switch', '-q', branch);
    await writeFile(join(first, 'first.txt'), 'first output\n');
    expect((await publishExperimentWork(first, branch)).ok).toBe(true);

    await writeFile(join(second, 'second.txt'), 'second output\n');
    const result = await publishExperimentWork(second, branch);

    expect(result).toMatchObject({ ok: true, capturedWork: true, error: null });
    expect(await remoteFile('first.txt')).toBe('first output\n');
    expect(await remoteFile('second.txt')).toBe('second output\n');
    expect(await readFile(join(second, 'first.txt'), 'utf8')).toBe('first output\n');
  });

  it('reports a real conflict and leaves the remote branch untouched', async () => {
    const first = await clone('first');
    const second = await clone('second');
    await sh(first, 'switch', '-q', branch);
    await sh(second, 'switch', '-q', branch);
    await writeFile(join(first, 'shared.txt'), 'first answer\n');
    expect((await publishExperimentWork(first, branch)).ok).toBe(true);

    await writeFile(join(second, 'shared.txt'), 'conflicting answer\n');
    const result = await publishExperimentWork(second, branch);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/could not be merged cleanly/i);
    expect(await remoteFile('shared.txt')).toBe('first answer\n');
    // The aborted merge does not leave the lane inside a half-merged checkout.
    expect((await sh(second, 'status', '--short')).trim()).toBe('');
  });
});
