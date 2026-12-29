import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, lstat, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { DiscoveryFileSync as DiscoveryFileSyncState } from '@kovan/shared';
import type { Config } from '../config.js';
import type { Encryptor } from '../crypto.js';
import type { Db } from '../db/client.js';
import { discoveries, discoveryFileSyncs } from '../db/schema.js';
import {
  fingerprintDiscoveryFiles,
  loadDiscoveryFileSnapshot,
  renderDiscoveryFiles,
  type WorkspaceRow,
} from './files.js';

const HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);
const GIT_TIMEOUT_MS = 30_000;

type SyncRow = typeof discoveryFileSyncs.$inferSelect;

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function rawGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        killSignal: 'SIGTERM',
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
        else
          resolve({
            code: 124,
            stdout,
            stderr: stderr || error.message,
          });
      },
    );
  });
}

function detail(result: GitResult): string {
  return (result.stderr || result.stdout || 'git failed').trim().split('\n').slice(-8).join('\n');
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const result = await rawGit(cwd, args, env);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${detail(result)}`);
  return result.stdout.trim();
}

function cleanError(error: unknown, token: string | null): string {
  let message = error instanceof Error ? error.message : String(error);
  if (token) message = message.split(token).join('[redacted]');
  return message.slice(0, 1200);
}

function remoteFor(workspace: WorkspaceRow, config: Config): string {
  if (!workspace.repoUrl) throw new Error('The brainwaves workspace has no repository.');
  const override = config.KOVAN_GIT_UPSTREAM;
  if (!override && !HOSTS.has(workspace.repoUrl.split('/')[0]!.toLowerCase()))
    throw new Error(
      `Kovan syncs discovery files to GitHub, GitLab and Bitbucket, not ${workspace.repoUrl}.`,
    );
  return override
    ? `${override.replace(/\/$/, '')}/${workspace.repoUrl}.git`
    : `https://${workspace.repoUrl}.git`;
}

async function writeAskpass(root: string): Promise<string> {
  const path = join(root, 'git-askpass.sh');
  await writeFile(
    path,
    `#!/bin/sh
case "$1" in
  *Username*|*username*) printf '%s\\n' 'x-access-token' ;;
  *) printf '%s\\n' "$KOVAN_GIT_TOKEN" ;;
esac
`,
    { mode: 0o700 },
  );
  return path;
}

async function ensureDirectory(root: string, relative: string): Promise<void> {
  let current = root;
  for (const part of relative.split('/').filter(Boolean)) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error(`Refusing to write through symlink ${relative}`);
      if (!stat.isDirectory()) throw new Error(`Repository path ${relative} is not a directory`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdir(current);
    }
  }
}

async function writeManagedFiles(
  root: string,
  files: Record<string, string | Buffer>,
): Promise<void> {
  for (const path of Object.keys(files).sort()) {
    if (path.split('/').some((part) => !part || part === '.' || part === '..'))
      throw new Error(`Unsafe managed path ${path}`);
    const absolute = join(root, path);
    await ensureDirectory(root, dirname(path));
    const temporary = `${absolute}.kovan-tmp-${process.pid}`;
    await writeFile(temporary, files[path]!);
    await rename(temporary, absolute);
  }
}

function shape(row: SyncRow): DiscoveryFileSyncState {
  return {
    discoveryId: row.discoveryId,
    status: row.status,
    fingerprint: row.fingerprint,
    commitSha: row.commitSha,
    error: row.error,
    queuedAt: row.queuedAt.toISOString(),
    syncedAt: row.syncedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Eventually mirrors canonical discovery artifacts into the brainwaves repository. The database
 * remains authoritative; git is the durable, inspectable provenance substrate. Syncs are serialized
 * in this process and retried honestly: a failed push never makes the database mutation fail.
 */
export class DiscoveryFileSync {
  private readonly pending = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private drainPromise: Promise<void> | null = null;
  private scanPromise: Promise<void> | null = null;
  private draining = false;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly enc: Encryptor,
    private readonly config: Config,
    private readonly log: (message: string) => void = () => {},
    private readonly debounceMs = 750,
  ) {}

  start(): void {
    if (!this.config.DISCOVERY_FILE_SYNC_ENABLED) return;
    this.scanPromise = this.scan().catch((error) =>
      this.log(`Discovery file sync scan: ${cleanError(error, null)}`),
    );
  }

  /** Queues a best-effort mirror update. Calls are cheap, idempotent and deliberately not awaited by mutations. */
  schedule(discoveryId: string): void {
    if (!this.config.DISCOVERY_FILE_SYNC_ENABLED || this.closed) return;
    const newlyQueued = !this.pending.has(discoveryId);
    this.pending.add(discoveryId);
    // Pending status changes go through the same in-process serialization as git writes. Otherwise
    // a slow queue-marker update can finish after the sync itself and incorrectly erase `synced`.
    // Duplicate schedules before the drain starts do not need duplicate markers: one queued mirror
    // run already snapshots every mutation that happened before it.
    if (newlyQueued)
      void this.enqueue(() => this.markPending(discoveryId)).catch((error) =>
        this.log(`Discovery file sync queue: ${cleanError(error, null)}`),
      );
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.drain().catch((error) =>
          this.log(`Discovery file sync: ${cleanError(error, null)}`),
        );
      }, this.debounceMs);
      this.timer.unref();
    }
  }

  /** Test and operator hook: run every currently queued sync and wait for the queue to empty. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // A drain already in progress can have made its final empty-queue check just before this
    // flush arrived. Loop until both the active drain and anything queued behind it are done.
    do {
      await this.drain();
    } while (this.pending.size && !this.closed);
  }

  /** Runs one sync after earlier syncs, recording failure in its status row instead of throwing it away. */
  async syncNow(discoveryId: string): Promise<DiscoveryFileSyncState | null> {
    await this.execute(discoveryId);
    return this.get(discoveryId);
  }

  async get(discoveryId: string): Promise<DiscoveryFileSyncState | null> {
    const [row] = await this.db
      .select()
      .from(discoveryFileSyncs)
      .where(eq(discoveryFileSyncs.discoveryId, discoveryId));
    return row ? shape(row) : null;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.scanPromise;
    await this.drainPromise;
    await this.tail;
  }

  /**
   * After a restart, queued rows alone are not enough: compare desired fingerprints and repair
   * drift. A brand-new discovery with only its creator participant is deliberately skipped, so
   * merely opening an idea still does not create its repository directory.
   */
  async scan(): Promise<void> {
    const rows = await this.db.select({ id: discoveries.id }).from(discoveries);
    for (const { id } of rows) {
      const snapshot = await loadDiscoveryFileSnapshot(this.db, id);
      if (!snapshot) continue;
      const [sync] = await this.db
        .select()
        .from(discoveryFileSyncs)
        .where(eq(discoveryFileSyncs.discoveryId, id));
      const activity =
        snapshot.messages.length > 0 ||
        snapshot.noteRevisions.length > 0 ||
        snapshot.questions.length > 0 ||
        snapshot.decisions.length > 0 ||
        snapshot.experimentProposals.length > 0 ||
        snapshot.experimentRuns.length > 0 ||
        snapshot.discovery.status !== 'active' ||
        snapshot.discovery.updatedAt > snapshot.discovery.createdAt ||
        snapshot.participants.some(
          ({ row }) =>
            row.userId !== snapshot.discovery.createdBy ||
            row.role !== 'owner' ||
            snapshot.participants.length !== 1,
        );
      if (!sync && !activity) continue;
      const desired = fingerprintDiscoveryFiles(renderDiscoveryFiles(snapshot));
      if (sync?.fingerprint !== desired) this.schedule(id);
    }
  }

  private drain(): Promise<void> {
    if (this.draining && this.drainPromise) return this.drainPromise;
    this.draining = true;
    const work = (async () => {
      try {
        while (this.pending.size && !this.closed) {
          const id = this.pending.values().next().value as string;
          this.pending.delete(id);
          await this.execute(id);
        }
      } finally {
        this.draining = false;
        if (this.pending.size && !this.closed)
          this.schedule(this.pending.values().next().value as string);
      }
    })();
    this.drainPromise = work;
    return work;
  }

  /** Serializes status transitions and git mutation in this process. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const execution = this.tail.then(task);
    this.tail = execution.then(
      () => {},
      () => {},
    );
    return execution;
  }

  /** Serializes git mutation in this process; one brainwaves repository cannot be pushed concurrently by us. */
  private execute(discoveryId: string): Promise<void> {
    return this.enqueue(() => this.run(discoveryId));
  }

  private async run(discoveryId: string): Promise<void> {
    let token: string | null = null;
    try {
      const snapshot = await loadDiscoveryFileSnapshot(this.db, discoveryId);
      if (!snapshot) return;
      if (!snapshot.workspace.gitTokenEnc)
        throw new Error(
          'The brainwaves workspace has no git access token; configure workspace git access so discoveries can be mirrored.',
        );
      token = this.enc.decrypt(snapshot.workspace.gitTokenEnc);
      const files = renderDiscoveryFiles(snapshot);
      const fingerprint = fingerprintDiscoveryFiles(files);
      const [existing] = await this.db
        .select()
        .from(discoveryFileSyncs)
        .where(eq(discoveryFileSyncs.discoveryId, discoveryId));
      if (existing?.status === 'synced' && existing.fingerprint === fingerprint) return;
      const commitSha = await this.mirror(
        snapshot.workspace,
        files,
        snapshot.discovery,
        fingerprint,
        token,
      );
      const now = new Date();
      await this.db
        .insert(discoveryFileSyncs)
        .values({
          discoveryId,
          status: 'synced',
          fingerprint,
          commitSha,
          error: null,
          queuedAt: now,
          syncedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: discoveryFileSyncs.discoveryId,
          set: {
            status: 'synced',
            fingerprint,
            commitSha,
            error: null,
            syncedAt: now,
            updatedAt: now,
          },
        });
    } catch (error) {
      const message = cleanError(error, token);
      const now = new Date();
      await this.db
        .insert(discoveryFileSyncs)
        .values({ discoveryId, status: 'error', error: message, queuedAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: discoveryFileSyncs.discoveryId,
          set: { status: 'error', error: message, updatedAt: now },
        });
      this.log(`Discovery file sync failed for ${discoveryId}: ${message}`);
    }
  }

  private async markPending(discoveryId: string): Promise<void> {
    const now = new Date();
    await this.db
      .insert(discoveryFileSyncs)
      .values({ discoveryId, status: 'pending', queuedAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: discoveryFileSyncs.discoveryId,
        set: { status: 'pending', error: null, queuedAt: now, updatedAt: now },
      });
  }

  /** Creates a fresh shallow worktree, writes only managed files, commits them, and pushes the default branch. */
  private async mirror(
    workspace: WorkspaceRow,
    files: Record<string, string | Buffer>,
    discovery: { id: string; title: string },
    fingerprint: string,
    token: string,
  ): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'kovan-discovery-sync-'));
    try {
      const work = join(root, 'repo');
      await mkdir(work);
      const askpass = await writeAskpass(root);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_ASKPASS: askpass,
        KOVAN_GIT_TOKEN: token,
        GIT_TERMINAL_PROMPT: '0',
      };
      const branch = workspace.defaultBranch;
      const remote = remoteFor(workspace, this.config);
      await git(work, ['init', '-q'], env);
      // `--initial-branch` is not available on every supported git installation; pointing HEAD at
      // the branch before the first commit is the compatible form.
      await git(work, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], env);
      await git(work, ['remote', 'add', 'origin', remote], env);
      const fetched = await rawGit(work, ['fetch', '--depth', '1', 'origin', branch], env);
      if (fetched.code === 0) await git(work, ['checkout', '-q', '-B', branch, 'FETCH_HEAD'], env);

      await writeManagedFiles(work, files);
      await git(work, ['config', 'user.name', 'Kovan Discovery Sync'], env);
      await git(work, ['config', 'user.email', 'kovan-discoveries@localhost'], env);
      const paths = Object.keys(files).sort();
      await git(work, ['add', '--', ...paths], env);
      const diff = await rawGit(work, ['diff', '--cached', '--quiet', '--'], env);
      if (diff.code !== 0 && diff.code !== 1) throw new Error(`git diff failed: ${detail(diff)}`);
      if (diff.code === 0) return await git(work, ['rev-parse', 'HEAD'], env);

      const cleanTitle = discovery.title.replace(/\s+/g, ' ').slice(0, 100);
      await git(
        work,
        [
          'commit',
          '-q',
          '-m',
          `Sync discovery: ${cleanTitle}\n\nDiscovery-Id: ${discovery.id}\nArtifact-Fingerprint: ${fingerprint}`,
        ],
        env,
      );
      const pushed = await rawGit(work, ['push', 'origin', `HEAD:refs/heads/${branch}`], env);
      if (pushed.code !== 0) {
        // A person may have pushed during our shallow fetch/commit window. Rebase the generated
        // commit once; genuine content conflicts remain an honest sync error rather than being overwritten.
        const firstFailure = detail(pushed);
        await git(work, ['fetch', '--depth', '1', 'origin', branch], env);
        await git(work, ['rebase', 'FETCH_HEAD'], env);
        const retry = await rawGit(work, ['push', 'origin', `HEAD:refs/heads/${branch}`], env);
        if (retry.code !== 0)
          throw new Error(`git push failed: ${firstFailure}; retry: ${detail(retry)}`);
      }
      return await git(work, ['rev-parse', 'HEAD'], env);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}
