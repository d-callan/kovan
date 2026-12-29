import { git } from '@kovan/git-engine';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Bindings } from './bindings.js';
import { SessionCheckouts } from './sessionCheckouts.js';

const WS = '22222222-2222-4222-8222-222222222222';
const session = (branch: string | null) => ({
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: WS,
  title: 'Seat race',
  branch,
});
let dir: string;
const sh = (cwd: string, ...args: string[]) => git(cwd, args);

async function machine(name: string) {
  const root = join(dir, name);
  await sh(dir, 'clone', '-q', join(dir, 'remote.git'), root);
  const userData = join(dir, `${name}-data`);
  const bindings = new Bindings(userData);
  await bindings.set(WS, root);
  const connected: string[] = [];
  const checkouts = new SessionCheckouts(
    bindings,
    userData,
    async (r) => connected.push(r),
    async () => true,
  );
  return { root, userData, bindings, checkouts, connected };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kovan-checkouts-'));
  const remote = join(dir, 'remote.git');
  await sh(dir, 'init', '-q', '--bare', remote);
  await sh(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const seed = join(dir, 'seed');
  await sh(dir, 'clone', '-q', join(dir, 'remote.git'), seed);
  await writeFile(join(seed, 'a.txt'), 'one\n');
  await sh(seed, 'add', '.');
  await sh(seed, '-c', 'user.name=s', '-c', 'user.email=s@k', 'commit', '-q', '-m', 'init');
  await sh(seed, 'push', '-q', 'origin', 'HEAD:main');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('session checkouts', () => {
  it('gives a session its own worktree, shared through the remote, and leaves main alone', async () => {
    const alice = await machine('alice');
    const bob = await machine('bob');
    const { root, created } = await alice.checkouts.ensure(session('kovan/seats'));
    expect(created).toBe(true);
    expect(root).not.toBe(alice.root);
    expect((await sh(alice.root, 'branch', '--show-current')).trim()).toBe('main');
    expect((await sh(root, 'branch', '--show-current')).trim()).toBe('kovan/seats');
    // The new branch went to the remote, so Bob starts from the same commit.
    expect((await sh(join(dir, 'remote.git'), 'rev-parse', 'kovan/seats')).trim()).toBeTruthy();
    expect(await alice.bindings.idFor(root)).toBe(WS);
    expect(await alice.bindings.worktree(root)).toMatchObject({
      mainRoot: alice.root,
      branch: 'kovan/seats',
    });
    // Agent setup follows into the worktree when the main checkout has it.
    expect(alice.connected).toEqual([root]);

    const b = await bob.checkouts.ensure(session('kovan/seats'));
    expect((await sh(b.root, 'rev-parse', 'HEAD')).trim()).toBe(
      (await sh(root, 'rev-parse', 'HEAD')).trim(),
    );
    // Asked again: the same checkout.
    expect((await alice.checkouts.ensure(session('kovan/seats'))).created).toBe(false);
    expect(await alice.checkouts.existing(session('kovan/seats'))).toBe(root);

    await alice.checkouts.remove(session('kovan/seats').id);
    expect(await alice.checkouts.existing(session('kovan/seats'))).toBeNull();
  });

  it('reuses an existing branch worktree without discarding its local state', async () => {
    const alice = await machine('alice');
    const manual = join(dir, 'manual-seats');
    await sh(alice.root, 'worktree', 'add', '-q', '-b', 'kovan/seats', manual);
    await writeFile(join(manual, 'local.txt'), 'person at work\n');

    const made = await alice.checkouts.ensure(session('kovan/seats'));
    expect(made).toEqual({ root: manual, created: false });
    expect(await readFile(join(manual, 'local.txt'), 'utf8')).toBe('person at work\n');
    expect(await alice.bindings.worktree(manual)).toMatchObject({
      mainRoot: alice.root,
      branch: 'kovan/seats',
    });
  });

  it('refuses an unrelated path at the reserved worktree location without overwriting it', async () => {
    const alice = await machine('alice');
    const task = session('kovan/seats');
    const repoHash = createHash('sha1').update(alice.root).digest('hex').slice(0, 8);
    const reserved = join(
      alice.userData,
      'worktrees',
      `${basename(alice.root)}-${repoHash}`,
      `seat-race-${task.id.slice(0, 8)}`,
    );
    await mkdir(reserved, { recursive: true });
    await writeFile(join(reserved, 'mine.txt'), 'do not overwrite\n');

    await expect(alice.checkouts.ensure(task)).rejects.toThrow();
    expect(await readFile(join(reserved, 'mine.txt'), 'utf8')).toBe('do not overwrite\n');
    expect(await alice.checkouts.existing(task)).toBeNull();
  });

  it('reports an unbound workspace instead of silently skipping checkout materialization', async () => {
    const userData = join(dir, 'unbound-data');
    const checkouts = new SessionCheckouts(
      new Bindings(userData),
      userData,
      async () => undefined,
      async () => false,
    );
    await expect(checkouts.ensure(session('kovan/seats'))).rejects.toThrow(
      "This workspace isn't set up on this machine yet.",
    );
  });

  it('uses the main checkout when it is on the session branch already', async () => {
    const alice = await machine('alice');
    expect((await alice.checkouts.ensure(session('main'))).root).toBe(alice.root);
    expect((await alice.checkouts.ensure(session(null))).root).toBe(alice.root);
  });
});
