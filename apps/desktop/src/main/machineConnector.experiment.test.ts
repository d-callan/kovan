import { git } from '@kovan/git-engine';
import { Bindings, SessionCheckouts } from '@kovan/runner';
import type { Machine, MachineRun, Task, Workspace } from '@kovan/shared';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publishExperimentWork, type ExperimentPublishResult } from './experimentPublish.js';
import { MachineConnector } from './machineConnector.js';

const execFileAsync = promisify(execFile);
const workspaceId = 'w1';
const taskId = 'experiment-task';
const branch = 'experiment/free-form-e2e';
const directory = 'free-form-e2e';
const instructions = `Work only inside the experiment directory \`${directory}\`. Its shape is free-form: write useful notes, scripts, data, or results there, and run scripts when asked.`;

const workspace = {
  id: workspaceId,
  orgId: 'o1',
  name: 'experiments',
  repoUrl: '',
} as Workspace;
const machine = { id: 'm1', name: 'integration-machine' } as Machine;

function makeRun(): MachineRun {
  return {
    id: 'run-e2e',
    taskId,
    machineId: 'm1',
    instructions,
    harness: 'kovan',
    model: 'auto',
    status: 'queued',
    attempt: 1,
    processId: null,
    claimedInstanceId: null,
    endReason: null,
    error: null,
    active: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claimedAt: null,
    startedAt: null,
    runHeartbeatAt: null,
    cancellationRequestedAt: null,
    endedAt: null,
  };
}

let dir: string;
let remote: string;

const sh = (cwd: string, ...args: string[]) => git(cwd, args);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kovan-machine-experiment-e2e-'));
  remote = join(dir, 'remote.git');
  await sh(dir, 'init', '-q', '--bare', remote);
  await sh(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const seed = join(dir, 'seed');
  await sh(dir, 'clone', '-q', remote, seed);
  await writeFile(join(seed, 'README.md'), '# experiments\n');
  await sh(seed, 'add', '.');
  await sh(seed, '-c', 'user.name=s', '-c', 'user.email=s@k', 'commit', '-q', '-m', 'init');
  await sh(seed, 'push', '-q', 'origin', 'HEAD:main');
});

afterEach(() => rm(dir, { recursive: true, force: true }));

describe('machine connector experiment execution', () => {
  it('materializes a real lane, runs free-form work, publishes it, then captures the reply', async () => {
    const machineRoot = join(dir, 'machine');
    await sh(dir, 'clone', '-q', remote, machineRoot);
    const userData = join(dir, 'machine-data');
    const bindings = new Bindings(userData);
    await bindings.set(workspaceId, machineRoot);
    const checkouts = new SessionCheckouts(
      bindings,
      userData,
      async () => undefined,
      async () => false,
    );

    const session = {
      id: taskId,
      workspaceId,
      title: 'Experiment — free-form end to end',
      branch,
      worktreePath: null,
      kind: 'planning',
      experimentId: 'experiment-1',
    } as Task;
    const run = makeRun();
    const openRuns = () =>
      ['queued', 'claimed', 'running'].includes(run.status) ? [{ ...run }] : [];
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const registrationBodies: { repos?: unknown; agents?: unknown }[] = [];
    const replies: string[] = [];
    let checkoutPath: string | null = null;

    const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      requests.push({ method, path, ...(body === undefined ? {} : { body }) });
      if (method === 'GET' && path === '/api/workspaces')
        return { workspaces: [{ ...workspace, repoUrl: remote }] } as T;
      if (method === 'POST' && path === '/api/orgs/o1/machines') {
        registrationBodies.push((body ?? {}) as { repos?: unknown; agents?: unknown });
        return { machine, runs: openRuns(), connectorInstanceActive: true } as T;
      }
      if (method === 'POST' && path === '/api/machines/m1/heartbeat')
        return { machine, runs: openRuns(), connectorInstanceActive: true } as T;
      if (method === 'POST' && path === '/api/machine-runs/run-e2e/claim') {
        run.status = 'claimed';
        run.claimedAt = new Date().toISOString();
        return { run: { ...run } } as T;
      }
      if (method === 'POST' && path === '/api/machine-runs/run-e2e/report') {
        const outcome = (body as { outcome: string }).outcome;
        if (outcome === 'started') {
          run.status = 'running';
          run.startedAt = new Date().toISOString();
          run.processId = (body as { processId?: string | null }).processId ?? null;
        } else run.status = outcome as MachineRun['status'];
        return {} as T;
      }
      if (method === 'POST' && path === '/api/machine-runs/run-e2e/reply') {
        replies.push((body as { text: string }).text);
        run.status = 'succeeded';
        run.endedAt = new Date().toISOString();
        return {} as T;
      }
      if (method === 'GET' && path === `/api/tasks/${taskId}`) return { task: session } as T;
      if (method === 'PUT' && path === `/api/tasks/${taskId}/checkout`) {
        checkoutPath = (body as { path: string }).path;
        session.worktreePath = checkoutPath;
        return {} as T;
      }
      throw new Error(`${method} ${path}`);
    };

    const lane = {
      running: false,
      reply: null as string | null,
      publishWarning: null as string | null,
      prompts: [] as { text: string; execution?: unknown }[],
    };
    let harnessDone: Promise<void> | null = null;
    let publication: ExperimentPublishResult | null = null;

    const connector = new MachineConnector({
      signedIn: () => true,
      connectorInstanceId: async () => 'integration-connector',
      request,
      bindings: () => bindings.all(),
      settings: async () => ({ agentOrder: [{ harness: 'kovan', model: 'auto' }] }),
      externalAgents: async () => [],
      accounts: async () => [],
      checkout: async (task) => (await checkouts.ensure(task)).root,
      prompt: async (_task, text, execution) => {
        lane.prompts.push({ text, ...(execution ? { execution } : {}) });
        lane.running = true;
        harnessDone = (async () => {
          try {
            if (!checkoutPath)
              throw new Error('The lane started before its checkout was reported.');
            const experimentDir = join(checkoutPath, directory);
            await mkdir(experimentDir, { recursive: true });
            await writeFile(
              join(experimentDir, 'probe.js'),
              "console.log('probe output from the experiment')\n",
            );
            const { stdout } = await execFileAsync(
              process.execPath,
              [join(experimentDir, 'probe.js')],
              { cwd: experimentDir },
            );
            await writeFile(join(experimentDir, 'result.txt'), `script stdout: ${stdout.trim()}\n`);
            await writeFile(
              join(experimentDir, 'notes.md'),
              '# Free-form notes\n\nThe fake harness chose this layout.\n',
            );
            publication = await publishExperimentWork(checkoutPath, branch);
            if (!publication.ok) lane.publishWarning = publication.error;
            lane.reply = publication.ok
              ? `Wrote and ran the probe in \`${directory}\`; the output is published.`
              : `Wrote and ran the probe, but publication failed.`;
          } catch (error) {
            lane.publishWarning = error instanceof Error ? error.message : String(error);
            lane.reply = 'The fake harness could not finish the experiment work.';
          }
        })();
      },
      laneRunning: () => lane.running,
      laneReply: () => lane.reply,
      lanePublishWarning: () => lane.publishWarning,
      laneId: () => (lane.running ? 'fake-lane' : null),
      stopLane: () => {
        lane.running = false;
        return true;
      },
      appVersion: 'integration-test',
    });

    await connector.tick();
    expect(harnessDone).toBeTruthy();
    await harnessDone!;

    expect(lane.prompts).toHaveLength(1);
    expect(lane.prompts[0]!.text).toContain(`\`${directory}\``);
    expect(lane.prompts[0]!.execution).toEqual({ harness: 'kovan', model: 'auto' });
    expect(checkoutPath).toBeTruthy();
    expect((await sh(checkoutPath!, 'branch', '--show-current')).trim()).toBe(branch);
    expect(publication).toMatchObject({ ok: true, capturedWork: true, error: null });

    const claimIndex = requests.findIndex((r) => r.path === '/api/machine-runs/run-e2e/claim');
    const checkoutIndex = requests.findIndex((r) => r.path === `/api/tasks/${taskId}/checkout`);
    const startedIndex = requests.findIndex(
      (r) =>
        r.path === '/api/machine-runs/run-e2e/report' &&
        (r.body as { outcome?: string }).outcome === 'started',
    );
    expect(claimIndex).toBeGreaterThanOrEqual(0);
    expect(checkoutIndex).toBeGreaterThan(claimIndex);
    expect(startedIndex).toBeGreaterThan(checkoutIndex);
    expect(registrationBodies[0]?.repos).toEqual([{ remote, path: machineRoot }]);
    expect(registrationBodies[0]?.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'kovan', ready: true, works: true }),
      ]),
    );

    const notesBeforeReply = await git(remote, ['show', `${branch}:${directory}/notes.md`]);
    const resultBeforeReply = await git(remote, ['show', `${branch}:${directory}/result.txt`]);
    expect(notesBeforeReply).toContain('The fake harness chose this layout.');
    expect(resultBeforeReply).toBe('script stdout: probe output from the experiment\n');
    expect(replies).toEqual([]);

    lane.running = false;
    await connector.tick();

    expect(replies).toEqual([
      `Wrote and ran the probe in \`${directory}\`; the output is published.`,
    ]);
    expect(run.status).toBe('succeeded');
    expect((await sh(checkoutPath!, 'status', '--short')).trim()).toBe('');
  });
});
