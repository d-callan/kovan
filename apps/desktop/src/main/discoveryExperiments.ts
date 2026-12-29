import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';

export interface DiscoveryExperimentInputFile {
  path: string;
  contentBase64: string;
}

export interface CapturedExperimentArtifact {
  path: string;
  sizeBytes: number;
  sha256: string;
  contentBase64: string | null;
  omitted: boolean;
}

export interface DiscoveryExperimentResult {
  exitCode: number | null;
  error?: string;
  log: string;
  artifacts: CapturedExperimentArtifact[];
}

export interface RunningDiscoveryExperiment {
  promise: Promise<DiscoveryExperimentResult>;
  cancel(): void;
}

const LOG_LIMIT = 200_000;
const FILE_CONTENT_LIMIT = 256_000;
const TOTAL_CONTENT_LIMIT = 2_000_000;
const ARTIFACT_LIMIT = 50;
const HASHABLE_LIMIT = 10_000_000;

function safeRelative(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 240 &&
    !path.startsWith('/') &&
    !/^[a-zA-Z]:/.test(path) &&
    !path.includes('\\') &&
    path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
  );
}

function inside(root: string, relative: string): string {
  if (!safeRelative(relative)) throw new Error(`Unsafe experiment path ${relative}`);
  const absolute = normalize(join(root, ...relative.split('/')));
  if (absolute !== root && !absolute.startsWith(root + sep))
    throw new Error(`Unsafe experiment path ${relative}`);
  return absolute;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function writeInputs(
  root: string,
  files: DiscoveryExperimentInputFile[],
): Promise<Map<string, string>> {
  const inputHashes = new Map<string, string>();
  for (const file of files) {
    const bytes = Buffer.from(file.contentBase64, 'base64');
    const target = inside(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    inputHashes.set(file.path, createHash('sha256').update(bytes).digest('hex'));
  }
  return inputHashes;
}

async function walk(root: string, current = root, depth = 0): Promise<string[]> {
  if (depth > 8) return [];
  const entries = await readdir(current, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const absolute = join(current, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...(await walk(root, absolute, depth + 1)));
    else if (entry.isFile()) out.push(absolute);
  }
  return out;
}

function posixRelative(root: string, absolute: string): string {
  return absolute
    .slice(root.length + 1)
    .split(sep)
    .join('/');
}

/** Captures new or changed files after the command, honestly omitting bytes beyond the budget. */
async function collectArtifacts(
  root: string,
  inputHashes: Map<string, string>,
): Promise<CapturedExperimentArtifact[]> {
  const files = (await walk(root)).sort();
  const artifacts: CapturedExperimentArtifact[] = [];
  let capturedBytes = 0;
  for (const absolute of files) {
    if (artifacts.length >= ARTIFACT_LIMIT) break;
    const path = posixRelative(root, absolute);
    const info = await stat(absolute);
    if (info.size > HASHABLE_LIMIT) continue;
    const digest = await hashFile(absolute);
    // Unchanged inputs are already canonical provenance; changed inputs are outputs too.
    if (inputHashes.get(path) === digest) continue;
    const withinFileLimit = info.size <= FILE_CONTENT_LIMIT;
    const withinTotalLimit = capturedBytes + info.size <= TOTAL_CONTENT_LIMIT;
    const capture = withinFileLimit && withinTotalLimit;
    const bytes = capture ? await readFile(absolute) : null;
    if (bytes) capturedBytes += bytes.length;
    artifacts.push({
      path,
      sizeBytes: info.size,
      sha256: digest,
      contentBase64: bytes ? bytes.toString('base64') : null,
      omitted: !capture,
    });
  }
  return artifacts;
}

/**
 * Executes one explicit shell command in a fresh scratch directory. This is deliberately not a
 * repository checkout and not an agent lane: provenance is the exact command, canonical inputs,
 * redacted-on-upload log, exit status, and capped changed-file capture.
 */
export function runDiscoveryExperiment(options: {
  root: string;
  command: string;
  inputFiles: DiscoveryExperimentInputFile[];
}): RunningDiscoveryExperiment {
  let child: ChildProcess | null = null;
  let cancelled = false;
  let killTimer: NodeJS.Timeout | null = null;
  const promise = (async (): Promise<DiscoveryExperimentResult> => {
    await rm(options.root, { recursive: true, force: true });
    await mkdir(options.root, { recursive: true });
    const inputHashes = await writeInputs(options.root, options.inputFiles);
    let log = '';
    const append = (chunk: Buffer | string) => {
      if (log.length >= LOG_LIMIT) return;
      log = (log + chunk.toString()).slice(0, LOG_LIMIT);
    };
    const shell = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh';
    const args =
      process.platform === 'win32' ? ['/d', '/s', '/c', options.command] : ['-c', options.command];
    const exit = await new Promise<{ code: number | null; error?: string }>((resolve) => {
      child = spawn(shell, args, {
        cwd: options.root,
        env: process.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);
      child.once('error', (error) => resolve({ code: null, error: error.message }));
      child.once('close', (code) => {
        if (killTimer) clearTimeout(killTimer);
        resolve(cancelled ? { code: null, error: 'cancelled' } : { code });
      });
    });
    const artifacts = await collectArtifacts(options.root, inputHashes).catch((error) => {
      append(
        `\n[artifact capture failed: ${error instanceof Error ? error.message : String(error)}]\n`,
      );
      return [];
    });
    return {
      exitCode: exit.code,
      ...(exit.error ? { error: exit.error } : {}),
      log,
      artifacts,
    };
  })();
  return {
    promise,
    cancel: () => {
      cancelled = true;
      if (!child) return;
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      killTimer = setTimeout(() => {
        try {
          if (process.platform !== 'win32' && child?.pid) process.kill(-child.pid, 'SIGKILL');
          else child?.kill('SIGKILL');
        } catch (error) {
          void error;
        }
      }, 2_000);
      killTimer.unref();
    },
  };
}
