import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discoveryMessages, orgMembers } from './db/schema.js';
import { auth, oauthLogin, startHarness, type Harness } from './test/harness.js';

const TOKEN = 'ghp_discoverysync_1234';
const run = promisify(execFile);

let h: Harness;
let host: Server;
let dir: string;
let bare: string;
let alice: { token: string; id: string; orgId: string };
let member: { token: string; id: string };
let outsider: { token: string; id: string };
let workspaceId: string;

const git = async (cwd: string, ...args: string[]) =>
  (
    await run('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      timeout: 60_000,
    })
  ).stdout;

/** A minimal smart-HTTP git host requiring the same basic-auth shape as the real relay. */
function gitHost(root: string): Server {
  return createServer((req, res) => {
    const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
      return;
    }
    const url = new URL(req.url!, 'http://host');
    const cgi = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method!,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_USER: 'discovery-sync',
      },
    });
    req.pipe(cgi.stdin);
    let out = Buffer.alloc(0);
    let sent = false;
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (sent) {
        res.write(chunk);
        return;
      }
      out = Buffer.concat([out, chunk]);
      const end = out.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = out.subarray(0, end).toString().split('\r\n');
      const status = Number(head.find((l) => l.startsWith('Status:'))?.split(' ')[1] ?? 200);
      const headers = Object.fromEntries(
        head
          .filter((l) => !l.startsWith('Status:'))
          .map((l) => l.split(/:\s*/, 2) as [string, string]),
      );
      res.writeHead(status, headers);
      res.write(out.subarray(end + 4));
      sent = true;
    });
    cgi.on('close', () => res.end());
  });
}

async function api(token: string, method: string, url: string, payload?: object) {
  const res = await h.app.inject({
    method: method as 'GET',
    url,
    headers: auth(token),
    ...(payload ? { payload } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON in tests
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

async function login(code: string, providerUserId: string) {
  return oauthLogin(h, 'github', code, {
    providerUserId,
    login: code,
    name: code[0]!.toUpperCase() + code.slice(1),
    email: `${code}@example.com`,
    emailVerified: true,
  });
}

async function inspectClone(name: string): Promise<string> {
  const checkout = join(dir, name);
  await git(dir, 'clone', '-q', bare, checkout);
  return checkout;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kovan-discovery-files-'));
  bare = join(dir, 'hosts', 'github.com', 'acme', 'brainwaves.git');
  await git(dir, 'init', '-q', '--bare', bare);
  await git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(bare, 'config', 'http.receivepack', 'true');
  const seed = join(dir, 'seed');
  await git(dir, 'clone', '-q', bare, seed);
  await git(seed, 'config', 'user.email', 'seed@example.com');
  await git(seed, 'config', 'user.name', 'Seed');
  await writeFile(join(seed, 'README.md'), '# brainwaves\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-qm', 'start');
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');

  host = gitHost(join(dir, 'hosts'));
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
  const port = (host.address() as AddressInfo).port;
  h = await startHarness({
    DISCOVERY_FILE_SYNC_ENABLED: 'true',
    KOVAN_GIT_UPSTREAM: `http://127.0.0.1:${port}`,
  });

  const a = await login('alice', '1');
  alice = { token: a.token, id: a.user.id, orgId: '' };
  alice.orgId = (await api(alice.token, 'GET', '/api/me')).body.orgs[0].id;
  const m = await login('member', '2');
  member = { token: m.token, id: m.user.id };
  const o = await login('outsider', '3');
  outsider = { token: o.token, id: o.user.id };
  await h.ctx.db
    .insert(orgMembers)
    .values({ orgId: alice.orgId, userId: member.id, role: 'member' });

  const workspace = await api(alice.token, 'POST', '/api/workspaces', {
    orgId: alice.orgId,
    name: 'brainwaves',
    repoUrl: 'github.com/acme/brainwaves',
  });
  expect(workspace.status).toBe(201);
  workspaceId = workspace.body.workspace.id;
  expect(
    (await api(alice.token, 'PUT', `/api/workspaces/${workspaceId}/git-access`, { token: TOKEN }))
      .status,
  ).toBe(200);
  expect(
    (
      await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
        brainwavesWorkspaceId: workspaceId,
      })
    ).status,
  ).toBe(200);
}, 60_000);

afterAll(async () => {
  await h.close();
  await new Promise<void>((resolve) => host.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

describe('brainwaves discovery file synchronization', () => {
  it('mirrors canonical discovery artifacts into the repository with provenance and status', async () => {
    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
      title: 'Can alignment probes transfer?',
      summary: 'Start with the smallest useful probe.',
    });
    expect(created.status).toBe(201);
    const discoveryId = created.body.discovery.id;
    const directory = created.body.discovery.directory;
    expect(
      (await api(alice.token, 'GET', `/api/discoveries/${discoveryId}/file-sync`)).body.fileSync,
    ).toBeNull();
    // Restart scanning must not materialize a directory merely because the idea was opened.
    await h.ctx.discoveryFileSync.scan();
    await h.ctx.discoveryFileSync.flush();
    expect(
      (await api(alice.token, 'GET', `/api/discoveries/${discoveryId}/file-sync`)).body.fileSync,
    ).toBeNull();

    expect(
      (
        await api(member.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
          body: 'The first result should be easy to falsify.',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(member.token, 'PUT', `/api/discoveries/${discoveryId}/note`, {
          baseRevision: 0,
          body: '# Probe transfer\n\nMeasure before scaling.',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/questions`, {
          title: 'Does transfer survive dataset shift?',
          body: 'Test the smallest shift first.',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/decisions`, {
          title: 'Use linear probes first',
          body: 'They are interpretable and cheap.',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/experiment-proposals`, {
          title: 'Tiny probe sweep',
          hypothesis: 'Transfer failure appears even in a tiny sweep.',
          method: 'Run three probes across two small datasets.',
        })
      ).status,
    ).toBe(201);

    await h.ctx.discoveryFileSync.flush();

    const state = await api(alice.token, 'GET', `/api/discoveries/${discoveryId}/file-sync`);
    expect(state.status).toBe(200);
    expect(state.body.fileSync).toMatchObject({
      discoveryId,
      status: 'synced',
      error: null,
      commitSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    expect(
      (await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/file-sync`)).status,
    ).toBe(404);
    const home = await api(member.token, 'GET', `/api/discoveries/${discoveryId}/home`);
    expect(home.body.fileSync).toMatchObject({ status: 'synced', discoveryId });

    const checkout = await inspectClone('inspect-first');
    const readme = await readFile(join(checkout, directory, 'README.md'), 'utf8');
    expect(readme).toContain('Can alignment probes transfer?');
    expect(readme).toContain('Alice');
    expect(readme).toContain('Member');
    expect(readme).toContain('Other files in this directory are left alone');
    expect(await readFile(join(checkout, directory, 'conversation.md'), 'utf8')).toContain(
      'The first result should be easy to falsify.',
    );
    expect(await readFile(join(checkout, directory, 'notes/current.md'), 'utf8')).toContain(
      'Measure before scaling.',
    );
    expect(
      await readFile(join(checkout, directory, 'notes/revisions/000001.md'), 'utf8'),
    ).toContain('Discovery note revision 1');
    expect(await readFile(join(checkout, directory, 'questions.md'), 'utf8')).toContain(
      'Does transfer survive dataset shift?',
    );
    expect(await readFile(join(checkout, directory, 'decisions.md'), 'utf8')).toContain(
      'Use linear probes first',
    );
    expect(await readFile(join(checkout, directory, 'experiments.md'), 'utf8')).toContain(
      'Tiny probe sweep',
    );
    const manifest = JSON.parse(
      await readFile(join(checkout, directory, 'kovan-discovery.json'), 'utf8'),
    ) as { format: number; discovery: { id: string }; artifacts: { noteRevisions: unknown[] } };
    expect(manifest).toMatchObject({ format: 1, discovery: { id: discoveryId } });
    expect(manifest.artifacts.noteRevisions).toHaveLength(1);
    const commitMessage = await git(checkout, 'log', '-1', '--format=%B');
    expect(commitMessage).toContain(`Discovery-Id: ${discoveryId}`);
    expect(commitMessage).toContain(`Artifact-Fingerprint: ${state.body.fileSync.fingerprint}`);

    // Experiment scratch files may share the discovery directory; Kovan rewrites only managed artifacts.
    await writeFile(join(checkout, directory, 'scratch-output.txt'), 'scratch result\n');
    await git(checkout, 'add', `${directory}/scratch-output.txt`);
    await git(
      checkout,
      '-c',
      'user.email=experiment@example.com',
      '-c',
      'user.name=Experiment',
      'commit',
      '-qm',
      'add scratch output',
    );
    await git(checkout, 'push', '-q', 'origin', 'HEAD:main');

    expect(
      (
        await api(alice.token, 'PUT', `/api/discoveries/${discoveryId}/note`, {
          baseRevision: 1,
          body: '# Probe transfer\n\nMeasure before scaling.\n\nAdd a negative control.',
        })
      ).status,
    ).toBe(200);
    await h.ctx.discoveryFileSync.flush();
    const second = await inspectClone('inspect-second');
    expect(await readFile(join(second, directory, 'notes/revisions/000001.md'), 'utf8')).toContain(
      'Measure before scaling.',
    );
    expect(await readFile(join(second, directory, 'notes/revisions/000002.md'), 'utf8')).toContain(
      'Add a negative control.',
    );
    expect(await readFile(join(second, directory, 'scratch-output.txt'), 'utf8')).toBe(
      'scratch result\n',
    );
    expect((await git(second, 'rev-list', '--count', 'main')).trim()).toBe('4');
  }, 60_000);

  it('can create the first commit in an empty brainwaves repository', async () => {
    const emptyBare = join(dir, 'hosts', 'github.com', 'acme', 'empty-brainwaves.git');
    await git(dir, 'init', '-q', '--bare', emptyBare);
    await git(emptyBare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await git(emptyBare, 'config', 'http.receivepack', 'true');

    const org = await api(alice.token, 'POST', '/api/orgs', { name: 'Empty brainwaves lab' });
    expect(org.status).toBe(200);
    const workspace = await api(alice.token, 'POST', '/api/workspaces', {
      orgId: org.body.org.id,
      name: 'empty brainwaves',
      repoUrl: 'github.com/acme/empty-brainwaves',
    });
    expect(workspace.status).toBe(201);
    const emptyWorkspaceId = workspace.body.workspace.id;
    expect(
      (
        await api(alice.token, 'PUT', `/api/workspaces/${emptyWorkspaceId}/git-access`, {
          token: TOKEN,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(alice.token, 'PATCH', `/api/orgs/${org.body.org.id}`, {
          brainwavesWorkspaceId: emptyWorkspaceId,
        })
      ).status,
    ).toBe(200);

    const created = await api(alice.token, 'POST', `/api/orgs/${org.body.org.id}/discoveries`, {
      title: 'First empty-repository idea',
    });
    expect(created.status).toBe(201);
    const discoveryId = created.body.discovery.id;
    // A database write without a queued in-process sync models a restart before the queue drained.
    await h.ctx.db.insert(discoveryMessages).values({
      discoveryId,
      userId: alice.id,
      body: 'The first artifact creates the branch honestly.',
    });
    await h.ctx.discoveryFileSync.scan();
    await h.ctx.discoveryFileSync.flush();
    const state = await api(alice.token, 'GET', `/api/discoveries/${discoveryId}/file-sync`);
    expect(state.body.fileSync).toMatchObject({ status: 'synced', error: null });

    const checkout = join(dir, 'inspect-empty');
    await git(dir, 'clone', '-q', emptyBare, checkout);
    expect(
      await readFile(join(checkout, created.body.discovery.directory, 'conversation.md'), 'utf8'),
    ).toContain('The first artifact creates the branch honestly.');
  }, 60_000);

  it('records git-access failures honestly and lets a manager retry after repair', async () => {
    expect(
      (await api(alice.token, 'PUT', `/api/workspaces/${workspaceId}/git-access`, { token: null }))
        .status,
    ).toBe(200);
    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
      title: 'Missing token provenance',
    });
    expect(created.status).toBe(201);
    const discoveryId = created.body.discovery.id;
    expect(
      (
        await api(member.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
          body: 'This must remain durable even when git is not configured.',
        })
      ).status,
    ).toBe(201);
    await h.ctx.discoveryFileSync.flush();

    const state = await api(alice.token, 'GET', `/api/discoveries/${discoveryId}/file-sync`);
    expect(state.body.fileSync).toMatchObject({ status: 'error', commitSha: null });
    expect(state.body.fileSync.error).toContain('no git access token');
    expect(
      (await api(member.token, 'POST', `/api/discoveries/${discoveryId}/file-sync`)).status,
    ).toBe(403);

    expect(
      (await api(alice.token, 'PUT', `/api/workspaces/${workspaceId}/git-access`, { token: TOKEN }))
        .status,
    ).toBe(200);
    const repaired = await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/file-sync`);
    expect(repaired.status).toBe(200);
    expect(repaired.body.fileSync).toMatchObject({
      status: 'synced',
      error: null,
      commitSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    const directory = created.body.discovery.directory;
    const checkout = await inspectClone('inspect-repaired');
    expect(await readFile(join(checkout, directory, 'conversation.md'), 'utf8')).toContain(
      'This must remain durable even when git is not configured.',
    );
  }, 60_000);
});
