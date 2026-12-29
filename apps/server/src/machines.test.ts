import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { machineConnectorInstances, machineRuns, machines, taskDependencies } from './db/schema.js';
import { ONLINE_MS } from './machines.js';
import { auth, connect, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: string; // owner
let aliceId: string;
let bob: string; // another owner
let eve: string; // not a member
let workspaceId: string;
let orgId: string;
let piKey: string; // a machine's key
let macKey: string; // another machine's key
let founder: string; // read + dispatch, like FounderOS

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

const key = async (name: string, scopes: string[]) =>
  (await api(alice, 'POST', `/api/workspaces/${workspaceId}/api-keys`, { name, scopes })).body
    .token as string;
const register = (token: string, body: object) =>
  api(token, 'POST', `/api/workspaces/${workspaceId}/machines`, body);
const start = (title: string, machine?: string | null, as = founder) =>
  api(as, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
    title,
    branch: `kovan/${title.toLowerCase().replace(/\W+/g, '-')}`,
    ...(machine === undefined ? {} : { machine, instructions: `Work on ${title}.` }),
  });
const machinesNow = async () =>
  (await api(founder, 'GET', `/api/workspaces/${workspaceId}/machines`)).body.machines as {
    id: string;
    name: string;
    online: boolean;
    running: number;
    slots: number;
  }[];

/** Frees every machine's slots: ends what runs. */
async function endAll() {
  const live = (await api(founder, 'GET', `/api/workspaces/${workspaceId}/tasks`)).body.tasks as {
    id: string;
  }[];
  for (const s of live) await api(alice, 'POST', `/api/tasks/${s.id}/end`, {});
}

const PI = {
  name: 'pi',
  platform: 'linux-arm64',
  slots: 1,
  agents: [
    { name: 'kovan', version: '0.9.0', ready: true, works: true, models: ['auto'] },
    { name: 'claude-code', version: '2.1.0', ready: true, works: true, models: ['sonnet'] },
  ],
  repos: [{ remote: 'git@github.com:acme/shop.git', path: '/home/pi/shop' }],
};

beforeAll(async () => {
  h = await startHarness();
  const aliceLogin = await oauthLogin(h, 'github', 'alice', {
    providerUserId: '1',
    login: 'alice',
  });
  alice = aliceLogin.token;
  aliceId = aliceLogin.user.id;
  bob = (await oauthLogin(h, 'github', 'bob', { providerUserId: '2', login: 'bob' })).token;
  eve = (await oauthLogin(h, 'github', 'eve', { providerUserId: '9', login: 'eve' })).token;
  orgId = (await api(alice, 'GET', '/api/me')).body.orgs[0].id;
  workspaceId = (
    await api(alice, 'POST', '/api/workspaces', {
      orgId,
      name: 'shop',
      repoUrl: 'https://github.com/acme/shop.git',
    })
  ).body.workspace.id;
  await api(alice, 'POST', `/api/workspaces/${workspaceId}/invites`, {
    githubLogin: 'bob',
    role: 'editor',
  });
  piKey = await key('pi', ['machine']);
  macKey = await key('mac', ['machine']);
  founder = await key('FounderOS', ['read', 'dispatch']);
});
afterAll(async () => {
  await h.close();
});

describe('machines', () => {
  it('register with their machine key, report in, and are listed online', async () => {
    const made = await register(piKey, PI);
    expect(made.status).toBe(200);
    expect(made.body.machine).toMatchObject({
      name: 'pi',
      platform: 'linux-arm64',
      slots: 1,
      running: 0,
      online: true,
      keyName: 'pi',
      repos: [{ remote: 'github.com/acme/shop', path: '/home/pi/shop' }],
      agents: PI.agents,
      access: 'personal',
      ownerName: 'alice',
    });
    const id = made.body.machine.id;
    // Registering again (the connector restarting) updates the same machine.
    const again = await register(piKey, { ...PI, slots: 1, agents: [PI.agents[0]] });
    expect(again.body.machine.id).toBe(id);
    expect(again.body.machine.agents).toHaveLength(1);
    await api(piKey, 'POST', `/api/machines/${id}/heartbeat`, { agents: PI.agents });
    // The name is the machine's: another key can't take it.
    expect((await register(macKey, PI)).status).toBe(409);
    // A dispatch key isn't a machine.
    expect((await register(founder, { ...PI, name: 'fake' })).status).toBe(403);

    const beat = await api(piKey, 'POST', `/api/machines/${id}/heartbeat`, { slots: 1 });
    expect(beat.status).toBe(200);
    expect((await api(macKey, 'POST', `/api/machines/${id}/heartbeat`, {})).status).toBe(403);
    expect((await api(piKey, 'POST', '/api/machines/nope/heartbeat', {})).status).toBe(404);
    expect((await api(founder, 'POST', `/api/machines/${id}/heartbeat`, {})).status).toBe(403);

    expect((await machinesNow()).map((m) => [m.name, m.online])).toEqual([['pi', true]]);
    expect((await api(eve, 'GET', `/api/workspaces/${workspaceId}/machines`)).status).toBe(404);
  });

  it('lets a signed-in desktop register its owner machine for the organization', async () => {
    const made = await api(alice, 'POST', `/api/orgs/${orgId}/machines`, {
      ...PI,
      name: 'alice-laptop',
      repos: [],
      connectorVersion: '0.10.0',
    });
    expect(made.status).toBe(200);
    expect(made.body.machine).toMatchObject({
      name: 'alice-laptop',
      keyName: null,
      ownerName: 'alice',
      scope: 'organization',
      connectorVersion: '0.10.0',
    });
    const id = made.body.machine.id as string;
    expect((await api(alice, 'POST', `/api/machines/${id}/heartbeat`, { slots: 2 })).status).toBe(
      200,
    );
    expect((await api(bob, 'POST', `/api/machines/${id}/heartbeat`, {})).status).toBe(403);
    expect(
      (await api(eve, 'POST', `/api/orgs/${orgId}/machines`, { ...PI, name: 'eve-laptop' })).status,
    ).toBe(403);
    expect((await api(bob, 'DELETE', `/api/orgs/${orgId}/machines/${id}`)).status).toBe(403);
    expect((await api(alice, 'DELETE', `/api/orgs/${orgId}/machines/${id}`)).status).toBe(200);
  });

  it('take work by id or "auto", within their slots, queueing when machines are offline', async () => {
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;
    // A session without a machine is a desktop's, as before.
    expect((await start('Desktop')).body.task).toMatchObject({ machine: null });

    const first = await start('Cart total', 'auto');
    expect(first.status).toBe(200);
    expect(first.body.task.machine).toEqual({ id: pi.id, name: 'pi' });
    expect((await machinesNow()).find((m) => m.name === 'pi')).toMatchObject({
      running: 1,
      slots: 1,
    });
    const beat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {
      connectorVersion: 'connector-test',
    });
    expect(beat.body.machine.connectorVersion).toBe('connector-test');
    expect(beat.body.runs).toHaveLength(1);
    expect(beat.body.runs[0]).toMatchObject({ taskId: first.body.task.id, status: 'queued' });
    // Its one slot is taken.
    const busy = await start('Second', 'auto');
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('machine_unavailable');
    expect(busy.body.error.message).toMatch(/busy/);
    expect((await start('Second', pi.id)).status).toBe(409);

    // A second machine holding the repository takes the next one.
    const mac = (
      await register(macKey, {
        name: 'mac',
        platform: 'darwin-arm64',
        slots: 2,
        agents: [{ name: 'kovan', version: '0.9.0', ready: true, works: true, models: ['auto'] }],
        repos: [{ remote: 'https://github.com/acme/shop', path: '/Users/me/shop' }],
      })
    ).body.machine;
    expect((await start('Second', 'auto')).body.task.machine.name).toBe('mac');

    // Free every slot, then let both machines miss three reports: offline. Work queues
    // instead of failing — an explicit choice waits for that machine, and "auto" falls back
    // to the least busy offline one when nothing online is free.
    await endAll();
    await h.ctx.db
      .update(machines)
      .set({ lastSeenAt: new Date(Date.now() - ONLINE_MS - 1000) })
      .where(eq(machines.id, mac.id));
    expect((await machinesNow()).find((m) => m.name === 'mac')!.online).toBe(false);
    const offline = await start('Third', mac.id);
    expect(offline.status).toBe(200);
    expect(offline.body.task.machine).toEqual({ id: mac.id, name: 'mac' });

    await h.ctx.db
      .update(machines)
      .set({ lastSeenAt: new Date(Date.now() - ONLINE_MS - 1000) })
      .where(eq(machines.id, pi.id));
    const queued = await start('Fourth', 'auto');
    expect(queued.status).toBe(200);
    // pi is empty (0 of 1) against mac's one queued run (1 of 2): the less loaded offline machine.
    expect(queued.body.task.machine.name).toBe('pi');
    // Sleeping machines hand out their backlog when the connector reports back.
    const wakeMac = await api(macKey, 'POST', `/api/machines/${mac.id}/heartbeat`, {});
    expect(wakeMac.body.runs.map((r: { taskId: string }) => r.taskId)).toEqual([
      offline.body.task.id,
    ]);
    const wakePi = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    expect(wakePi.body.runs.map((r: { taskId: string }) => r.taskId)).toEqual([
      queued.body.task.id,
    ]);

    // Nobody outside the workspace learns anything about its machines.
    const outside = await start('Peek', 'auto', eve);
    expect(outside.status).toBe(404);
  });

  it('uses advertised execution capabilities when choosing machines', async () => {
    await endAll();
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;
    const mac = (await machinesNow()).find((m) => m.name === 'mac')!;
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    await api(macKey, 'POST', `/api/machines/${mac.id}/heartbeat`, { agents: [] });
    const withoutRunner = await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'No runnable harness',
      branch: 'kovan/no-runnable-harness',
      machine: mac.id,
      instructions: 'Try a machine with no configured harness.',
    });
    expect(withoutRunner.status).toBe(409);
    expect(withoutRunner.body.error.message).toContain('no ready harness configured');

    await api(macKey, 'POST', `/api/machines/${mac.id}/heartbeat`, {
      agents: [
        { name: 'claude-code', version: '2.1.0', ready: true, works: true, models: ['opus'] },
        { name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true },
      ],
    });

    const explicit = await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Wrong model explicit',
      branch: 'kovan/wrong-model-explicit',
      machine: mac.id,
      instructions: 'Try the wrong model.',
      machineHarness: 'claude-code',
      machineModel: 'sonnet',
    });
    expect(explicit.status).toBe(409);
    expect(explicit.body.error.message).toContain('model sonnet');

    const made = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Capability choice',
      branch: 'kovan/capability-choice',
      machine: 'auto',
      instructions: 'Use the capable machine.',
      machineHarness: 'claude-code',
      machineModel: 'sonnet',
    });
    expect(made.status).toBe(200);
    expect(made.body.task.machine).toEqual({ id: pi.id, name: 'pi' });

    expect(await h.ctx.machines.choose(workspaceId, aliceId, 'auto', { resume: true })).toBe(
      mac.id,
    );

    const incapableAuto = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Unavailable capability',
      branch: 'kovan/unavailable-capability',
      machine: 'auto',
      instructions: 'Try a model no machine has configured.',
      machineHarness: 'claude-code',
      machineModel: 'missing-model',
    });
    expect(incapableAuto.status).toBe(409);
    expect(incapableAuto.body.error.message).toContain('can run the requested work');
  });

  it('delegates a machineless ready task as its explicit activation', async () => {
    await endAll();
    const made = await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Ready for a machine',
      branch: 'kovan/ready-for-a-machine',
      taskState: 'ready',
    });
    expect(made.status).toBe(200);
    const session = made.body.task;
    expect(session).toMatchObject({ taskState: 'ready', machine: null, machineRun: null });

    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;
    // Another member cannot spend Alice's machine capacity; personal machines stay owner-only.
    expect(
      (
        await api(bob, 'POST', `/api/tasks/${session.id}/machine-delegate`, {
          machine: pi.id,
          instructions: "Try to use Alice's machine.",
        })
      ).status,
    ).toBe(404);
    const delegated = await api(alice, 'POST', `/api/tasks/${session.id}/machine-delegate`, {
      machine: pi.id,
      instructions: 'Implement the ready task and run its tests.',
      machineHarness: 'claude-code',
      machineModel: 'sonnet',
    });
    expect(delegated.status).toBe(200);
    expect(delegated.body.task).toMatchObject({
      taskState: 'active',
      machine: { id: pi.id, name: 'pi' },
    });
    expect(delegated.body.task.machineRun).toMatchObject({
      machineId: pi.id,
      instructions: 'Implement the ready task and run its tests.',
      harness: 'claude-code',
      model: 'sonnet',
      status: 'queued',
      attempt: 1,
    });
    const beat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    expect(beat.body.runs.map((r: { taskId: string }) => r.taskId)).toContain(session.id);

    // First delegation is singular; existing machine work uses retry/reassign/cancel instead.
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${session.id}/machine-delegate`, {
          machine: pi.id,
          instructions: 'Try to duplicate it.',
        })
      ).status,
    ).toBe(409);
  });

  it('enforces execution dependencies before the first machine delegation', async () => {
    await endAll();
    const blocker = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'Dependency foundation',
        branch: 'kovan/dependency-foundation',
        taskState: 'draft',
      })
    ).body.task as { id: string };
    const dependent = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'Dependency follower',
        branch: 'kovan/dependency-follower',
        taskState: 'ready',
      })
    ).body.task as { id: string };
    await h.ctx.db
      .insert(taskDependencies)
      .values({ taskId: dependent.id, dependsOnTaskId: blocker.id });
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;

    const blocked = await api(alice, 'POST', `/api/tasks/${dependent.id}/machine-delegate`, {
      machine: pi.id,
      instructions: 'Start the follower early.',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('dependencies_unfinished');
    expect(blocked.body.error.message).toContain('Dependency foundation');
    const stillWaiting = await api(alice, 'GET', `/api/tasks/${dependent.id}`);
    expect(stillWaiting.body.task).toMatchObject({
      taskState: 'ready',
      machine: null,
      machineRun: null,
    });

    expect(
      (
        await api(alice, 'POST', `/api/tasks/${blocker.id}/machine-delegate`, {
          machine: pi.id,
          instructions: 'Build the foundation.',
        })
      ).status,
    ).toBe(200);
    expect((await api(alice, 'POST', `/api/tasks/${blocker.id}/end`, {})).status).toBe(200);
    expect(
      (await api(alice, 'PATCH', `/api/tasks/${blocker.id}/task-state`, { state: 'done' })).status,
    ).toBe(200);

    const delegated = await api(alice, 'POST', `/api/tasks/${dependent.id}/machine-delegate`, {
      machine: pi.id,
      instructions: 'Now build the follower.',
    });
    expect(delegated.status).toBe(200);
    expect(delegated.body.task).toMatchObject({
      taskState: 'active',
      machine: { id: pi.id },
    });
    expect(delegated.body.task.machineRun).toMatchObject({
      instructions: 'Now build the follower.',
      status: 'queued',
    });
  });

  it('lets a person explicitly override dependency ordering for machine delegation', async () => {
    await endAll();
    const blocker = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'Machine override foundation',
        branch: 'kovan/machine-override-foundation',
        taskState: 'draft',
      })
    ).body.task as { id: string };
    const dependent = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'Machine override follower',
        branch: 'kovan/machine-override-follower',
        taskState: 'ready',
      })
    ).body.task as { id: string };
    await h.ctx.db
      .insert(taskDependencies)
      .values({ taskId: dependent.id, dependsOnTaskId: blocker.id });
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;

    const blocked = await api(alice, 'POST', `/api/tasks/${dependent.id}/machine-delegate`, {
      machine: pi.id,
      instructions: 'Start the follower early.',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('dependencies_unfinished');

    const delegated = await api(alice, 'POST', `/api/tasks/${dependent.id}/machine-delegate`, {
      machine: pi.id,
      instructions: 'Start the follower early, deliberately.',
      overrideDependencies: true,
    });
    expect(delegated.status).toBe(200);
    expect(delegated.body.task).toMatchObject({
      taskState: 'active',
      machine: { id: pi.id },
    });
    expect(delegated.body.task.machineRun).toMatchObject({
      instructions: 'Start the follower early, deliberately.',
      status: 'queued',
    });
    expect(
      (await api(alice, 'GET', `/api/tasks/${dependent.id}/activity`)).body.activity.some(
        (entry: { kind: string; text: string; detail: string | null }) =>
          entry.kind === 'task_dependency_overridden' &&
          entry.text === 'alice started the task before its dependencies finished' &&
          entry.detail === '“Machine override foundation”',
      ),
    ).toBe(true);
  });

  it('claims, leases, retries and completes first-class machine runs', async () => {
    await endAll();
    const made = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Instructed',
      branch: 'kovan/instructed',
      taskState: 'draft',
      machine: 'auto',
      instructions: 'Fix the cart total and run its tests.',
      machineHarness: 'claude-code',
      machineModel: 'sonnet',
    });
    expect(made.status).toBe(200);
    const session = made.body.task;
    expect(session.taskState).toBe('draft');
    const key = session.machine.name === 'pi' ? piKey : macKey;
    const wrongKey = key === piKey ? macKey : piKey;

    const beat = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {});
    expect(beat.body.runs).toHaveLength(1);
    const run = beat.body.runs[0];
    expect(run).toMatchObject({
      taskId: session.id,
      machineId: session.machine.id,
      instructions: 'Fix the cart total and run its tests.',
      harness: 'claude-code',
      model: 'sonnet',
      status: 'queued',
      attempt: 1,
    });

    expect((await api(wrongKey, 'POST', `/api/machine-runs/${run.id}/claim`)).status).toBe(403);
    const claimed = await api(key, 'POST', `/api/machine-runs/${run.id}/claim`);
    expect(claimed.status).toBe(200);
    expect(claimed.body.run).toMatchObject({ status: 'claimed', attempt: 1 });
    expect(
      (await api(wrongKey, 'POST', `/api/machine-runs/${run.id}/report`, { outcome: 'started' }))
        .status,
    ).toBe(403);
    const started = await api(key, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'lane-1',
    });
    expect(started.status).toBe(200);
    expect(started.body.run).toMatchObject({ status: 'running', processId: 'lane-1' });

    const live = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {
      activeRuns: [run.id],
    });
    expect(live.status).toBe(200);
    let view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.taskState).toBe('active');
    expect(view.machineRun).toMatchObject({
      id: run.id,
      status: 'running',
      harness: 'claude-code',
      model: 'sonnet',
      processId: 'lane-1',
      active: true,
    });
    expect(await h.ctx.machines.leaseStates()).toEqual([{ taskId: session.id, active: true }]);
    expect((await api(alice, 'POST', `/api/tasks/${session.id}/machine-retry`)).status).toBe(409);

    const expired = new Date(Date.now() - ONLINE_MS - 1000);
    await h.ctx.db
      .update(machineRuns)
      .set({ startedAt: expired, runHeartbeatAt: expired })
      .where(eq(machineRuns.id, run.id));
    view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineOnline).toBe(true);
    expect(view.machineRun.active).toBe(false);
    expect(await h.ctx.machines.leaseStates()).toEqual([{ taskId: session.id, active: false }]);
    expect((await api(bob, 'POST', `/api/tasks/${session.id}/machine-retry`)).status).toBe(403);
    expect((await api(alice, 'POST', `/api/tasks/${session.id}/machine-retry`)).status).toBe(200);

    const retry = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {});
    expect(retry.body.runs[0]).toMatchObject({
      id: run.id,
      status: 'queued',
      attempt: 2,
      instructions: 'Fix the cart total and run its tests.',
    });
    expect((await api(key, 'POST', `/api/machine-runs/${run.id}/claim`)).status).toBe(200);
    expect(
      (
        await api(key, 'POST', `/api/machine-runs/${run.id}/report`, {
          outcome: 'started',
          processId: 'lane-2',
        })
      ).status,
    ).toBe(200);

    await api(alice, 'POST', `/api/tasks/${session.id}/join`, { mode: 'join' });
    const c = await connect(h, alice);
    await c.waitFor((m) => m.type === 'welcome');
    c.send({ type: 'task.subscribe', taskId: session.id });
    await c.waitFor((m) => m.type === 'task.snapshot');
    c.send({
      type: 'lane.events',
      taskId: session.id,
      events: [
        { type: 'turn_start', turnId: 'machine-turn', model: 'claude-code · sonnet' },
        { type: 'turn_end', turnId: 'machine-turn', reason: 'done', cost: 0.01 },
      ],
    });
    await c.waitFor((m) => m.type === 'lane.events');
    c.close();
    await expect
      .poll(
        async () =>
          (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task.machineRun?.status,
      )
      .toBe('succeeded');
    const done = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(done.machineRun).toMatchObject({
      status: 'succeeded',
      endReason: 'done',
      error: null,
      active: false,
    });
    const finished = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {});
    expect(finished.body.runs).toEqual([]);
  });

  it('expires abandoned leases without requeueing possibly-zombie work', async () => {
    await endAll();
    const made = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Abandoned lease',
      branch: 'kovan/abandoned-lease',
      machine: 'auto',
      instructions: 'Work until the machine disappears.',
    });
    const session = made.body.task;
    const key = session.machine.name === 'pi' ? piKey : macKey;
    const beat = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {});
    const run = beat.body.runs[0];
    await api(key, 'POST', `/api/machine-runs/${run.id}/claim`);
    await api(key, 'POST', `/api/machine-runs/${run.id}/report`, { outcome: 'started' });

    const expiredAt = new Date(Date.now() - ONLINE_MS - 1000);
    await h.ctx.db
      .update(machineRuns)
      .set({ startedAt: expiredAt, runHeartbeatAt: expiredAt })
      .where(eq(machineRuns.id, run.id));
    const expired = await h.ctx.machines.expireStaleRuns();
    expect(expired.map((r) => r.id)).toContain(run.id);
    const [closed] = await h.ctx.db.select().from(machineRuns).where(eq(machineRuns.id, run.id));
    expect(closed).toMatchObject({ status: 'failed', endReason: 'lease_expired' });
    // The sweep does not resurrect work by itself: a lane may still be a zombie on the lost
    // machine. The owner explicitly retries once they have reconciled that machine.
    expect(
      (await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {})).body.runs,
    ).toEqual([]);

    // Retrying review work explicitly reopens the ended room before the connector prompts it.
    const ended = await api(alice, 'POST', `/api/tasks/${session.id}/end`, { diff: 'diff' });
    expect(ended.body.task).toMatchObject({ status: 'ended', taskState: 'review' });
    expect((await api(alice, 'POST', `/api/tasks/${session.id}/machine-retry`)).status).toBe(200);
    const reopened = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(reopened).toMatchObject({ status: 'active', taskState: 'active' });
  });

  it('expires crash-after-claim work before startup without resurrecting it', async () => {
    await endAll();
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    const made = await start('Crash after claim', pi.id);
    expect(made.status).toBe(200);
    const session = made.body.task;
    const beat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    const run = beat.body.runs[0];

    const claimed = await api(piKey, 'POST', `/api/machine-runs/${run.id}/claim`);
    expect(claimed.status).toBe(200);
    expect(claimed.body.run).toMatchObject({
      status: 'claimed',
      startedAt: null,
      runHeartbeatAt: null,
      active: true,
    });
    // A claimed run holds its slot even before startup, and cannot be retried while its
    // claim lease is still fresh: the connector may be about to report the lane it launched.
    expect((await machinesNow()).find((m) => m.name === 'pi')).toMatchObject({ running: 1 });
    expect((await api(alice, 'POST', `/api/tasks/${session.id}/machine-retry`)).status).toBe(409);

    // The connector crashes after the claim and before any started/failed report. Once the
    // claim lease is stale, the sweep closes the run instead of silently requeueing it: the
    // prompt may or may not have reached a local harness before the crash.
    const expiredAt = new Date(Date.now() - ONLINE_MS - 1000);
    await h.ctx.db
      .update(machineRuns)
      .set({ claimedAt: expiredAt })
      .where(eq(machineRuns.id, run.id));
    await h.ctx.db.update(machines).set({ lastSeenAt: expiredAt }).where(eq(machines.id, pi.id));
    expect(await h.ctx.machines.leaseStates()).toEqual([{ taskId: session.id, active: false }]);
    const expired = await h.ctx.machines.expireStaleRuns();
    expect(expired.map((r) => r.id)).toContain(run.id);
    const closed = (
      await h.ctx.db.select().from(machineRuns).where(eq(machineRuns.id, run.id))
    )[0]!;
    expect(closed).toMatchObject({
      status: 'failed',
      endReason: 'lease_expired',
      startedAt: null,
      processId: null,
    });
    expect(closed.error).toBe(
      'The machine claimed this work but stopped reporting before it started.',
    );
    expect(closed.endedAt).not.toBeNull();
    expect((await machinesNow()).find((m) => m.name === 'pi')).toMatchObject({
      running: 0,
      online: false,
    });

    // Neither a later heartbeat nor a late started report resurrects the closed attempt.
    expect((await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {})).body.runs).toEqual(
      [],
    );
    const late = await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'lane-after-crash',
    });
    expect(late.status).toBe(200);
    expect(late.body.run).toMatchObject({ status: 'failed', processId: null });

    // Recovery remains explicit: the owner reconciles the crashed machine, then retries the
    // same assignment as a fresh attempt before the connector claims and starts it normally.
    const retried = await api(alice, 'POST', `/api/tasks/${session.id}/machine-retry`);
    expect(retried.status).toBe(200);
    expect(retried.body.task.machineRun).toMatchObject({
      id: run.id,
      status: 'queued',
      attempt: 2,
      processId: null,
      claimedAt: null,
      startedAt: null,
      runHeartbeatAt: null,
    });
    const retryBeat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    expect(retryBeat.body.runs[0]).toMatchObject({ id: run.id, status: 'queued', attempt: 2 });
    expect((await api(piKey, 'POST', `/api/machine-runs/${run.id}/claim`)).status).toBe(200);
    const started = await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'lane-after-retry',
    });
    expect(started.status).toBe(200);
    expect(started.body.run).toMatchObject({
      status: 'running',
      attempt: 2,
      processId: 'lane-after-retry',
      active: true,
    });
    await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, { outcome: 'cancelled' });
  });

  it('records instruction-free checkout failure before claim without pretending a harness started', async () => {
    await endAll();
    const existing = (await machinesNow()).find((m) => m.name === 'pi');
    const pi = existing ?? (await register(piKey, PI)).body.machine;
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    const made = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Conflicted checkout',
      branch: 'kovan/conflicted-checkout',
      machine: pi.id,
    });
    expect(made.status).toBe(200);
    const session = made.body.task;
    const beat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    const run = beat.body.runs[0];
    expect(run).toMatchObject({ status: 'queued', instructions: null });

    const failed = await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'failed',
      attempt: 1,
      error: 'Checkout failed: the worktree path already exists.',
    });
    expect(failed.status).toBe(200);
    expect(failed.body.run).toMatchObject({
      status: 'failed',
      endReason: 'startup',
      startedAt: null,
      processId: null,
      active: false,
    });
    expect(failed.body.run.error).toContain('worktree path already exists');
    expect((await machinesNow()).find((m) => m.name === 'pi')).toMatchObject({ running: 0 });
    expect((await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {})).body.runs).toEqual(
      [],
    );
    const view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineRun).toMatchObject({ status: 'failed', startedAt: null, processId: null });

    const retried = await api(alice, 'POST', `/api/tasks/${session.id}/machine-retry`);
    expect(retried.status).toBe(200);
    expect(retried.body.task.machineRun).toMatchObject({
      status: 'queued',
      attempt: 2,
      claimedAt: null,
      startedAt: null,
      processId: null,
    });
    expect(
      (await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {})).body.runs[0],
    ).toMatchObject({ id: run.id, status: 'queued', attempt: 2 });

    const stale = await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'failed',
      attempt: 1,
      error: 'Checkout failed: stale sleeping preparation.',
    });
    expect(stale.status).toBe(409);
    const afterStale = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(afterStale.machineRun).toMatchObject({ status: 'queued', attempt: 2, error: null });
  });

  it("does not let a sleeping machine's stale start report claim a retried attempt", async () => {
    await endAll();
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    const made = await start('Sleeping machine', pi.id);
    expect(made.status).toBe(200);
    const session = made.body.task;
    const beat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    const run = beat.body.runs[0];
    await api(piKey, 'POST', `/api/machine-runs/${run.id}/claim`);
    await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'sleeping-lane',
    });
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, { activeRuns: [run.id] });

    // The host sleeps. Both the machine presence lease and the run's active-process lease
    // go stale, so the sweep closes the run rather than treating the frozen lane as healthy.
    const expiredAt = new Date(Date.now() - ONLINE_MS - 1000);
    await h.ctx.db
      .update(machineRuns)
      .set({ startedAt: expiredAt, runHeartbeatAt: expiredAt })
      .where(eq(machineRuns.id, run.id));
    await h.ctx.db.update(machines).set({ lastSeenAt: expiredAt }).where(eq(machines.id, pi.id));
    expect((await machinesNow()).find((m) => m.name === 'pi')).toMatchObject({
      running: 1,
      online: false,
    });
    const expired = await h.ctx.machines.expireStaleRuns();
    expect(expired.map((r) => r.id)).toContain(run.id);
    expect((await machinesNow()).find((m) => m.name === 'pi')).toMatchObject({ running: 0 });

    // The owner explicitly retries on the same machine. The sleeping connector may still be
    // frozen between launching its old lane and reporting that start, so its stale report
    // must not claim the fresh queued attempt when the host wakes.
    const retried = await api(alice, 'POST', `/api/tasks/${session.id}/machine-retry`);
    expect(retried.status).toBe(200);
    expect(retried.body.task.machineRun).toMatchObject({
      status: 'queued',
      attempt: 2,
      processId: null,
    });
    const stale = await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'sleeping-lane',
    });
    expect(stale.status).toBe(409);
    let view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineRun).toMatchObject({ status: 'queued', attempt: 2, processId: null });

    // On wake the connector receives the retried assignment normally, claims it afresh, and
    // only then can report the new lane process.
    const wake = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    expect(wake.body.machine.online).toBe(true);
    expect(wake.body.runs[0]).toMatchObject({ id: run.id, status: 'queued', attempt: 2 });
    expect((await api(piKey, 'POST', `/api/machine-runs/${run.id}/claim`)).status).toBe(200);
    const started = await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'lane-after-wake',
    });
    expect(started.status).toBe(200);
    expect(started.body.run).toMatchObject({
      status: 'running',
      attempt: 2,
      processId: 'lane-after-wake',
    });
    view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineRun).toMatchObject({ status: 'running', processId: 'lane-after-wake' });
    await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, { outcome: 'cancelled' });
  });

  it('ignores a zombie lane ending with the wrong process identity', async () => {
    await endAll();
    const made = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Process identity',
      branch: 'kovan/process-identity',
      machine: 'auto',
      instructions: 'Finish only for the current attempt.',
    });
    const session = made.body.task;
    const key = session.machine.name === 'pi' ? piKey : macKey;
    const beat = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {});
    const run = beat.body.runs[0];
    await api(key, 'POST', `/api/machine-runs/${run.id}/claim`);
    await api(key, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'new-lane',
    });
    await api(alice, 'POST', `/api/tasks/${session.id}/join`, { mode: 'join' });
    const c = await connect(h, alice);
    await c.waitFor((m) => m.type === 'welcome');

    c.send({
      type: 'lane.events',
      taskId: session.id,
      events: [
        { type: 'turn_start', turnId: 'old-turn', processId: 'old-lane' },
        { type: 'turn_end', turnId: 'old-turn', reason: 'done', processId: 'old-lane' },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    let view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineRun).toMatchObject({ status: 'running', processId: 'new-lane' });

    c.send({
      type: 'lane.events',
      taskId: session.id,
      events: [
        { type: 'turn_start', turnId: 'new-turn', processId: 'new-lane' },
        { type: 'turn_end', turnId: 'new-turn', reason: 'done', processId: 'new-lane' },
      ],
    });
    await expect
      .poll(
        async () =>
          (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task.machineRun?.status,
      )
      .toBe('succeeded');
    view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineRun.endReason).toBe('done');
    c.close();
  });

  it('delivers cancellation to live runs and records connector acknowledgement', async () => {
    await endAll();
    const made = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Cancellable',
      branch: 'kovan/cancellable',
      machine: 'auto',
      instructions: 'Work until asked to stop.',
    });
    const session = made.body.task;
    const key = session.machine.name === 'pi' ? piKey : macKey;
    const beat = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {});
    const run = beat.body.runs[0];
    await api(key, 'POST', `/api/machine-runs/${run.id}/claim`);
    await api(key, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'lane-cancel',
    });
    await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {
      activeRuns: [run.id],
    });
    expect((await api(bob, 'POST', `/api/tasks/${session.id}/machine-cancel`)).status).toBe(403);
    expect((await api(alice, 'POST', `/api/tasks/${session.id}/machine-cancel`)).status).toBe(200);
    let view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineRun).toMatchObject({ status: 'running', active: true });
    expect(view.machineRun.cancellationRequestedAt).not.toBeNull();
    const delivered = await api(key, 'POST', `/api/machines/${session.machine.id}/heartbeat`, {
      activeRuns: [run.id],
    });
    expect(delivered.body.runs[0].cancellationRequestedAt).not.toBeNull();
    const ack = await api(key, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'cancelled',
      processId: 'lane-cancel',
    });
    expect(ack.body.run).toMatchObject({ status: 'cancelled', endReason: 'cancelled' });
    view = (await api(founder, 'GET', `/api/tasks/${session.id}`)).body.task;
    expect(view.machineRun.status).toBe('cancelled');
  });

  it('say where their checkout is, and that shows on the session and in events', async () => {
    await endAll();
    const s = (await start('Checkout', 'auto')).body.task;
    const mine = s.machine.name === 'pi' ? piKey : macKey;
    const other = mine === piKey ? macKey : piKey;
    expect(
      (await api(other, 'PUT', `/api/tasks/${s.id}/checkout`, { path: '/tmp/x' })).status,
    ).toBe(403);
    const set = await api(mine, 'PUT', `/api/tasks/${s.id}/checkout`, {
      path: '/srv/work/shop-checkout',
    });
    expect(set.status).toBe(200);
    const view = (await api(founder, 'GET', `/api/tasks/${s.id}`)).body.task;
    expect(view).toMatchObject({ machine: s.machine, worktreePath: '/srv/work/shop-checkout' });
    const desktop = (await start('Plain')).body.task;
    expect(
      (await api(mine, 'PUT', `/api/tasks/${desktop.id}/checkout`, { path: '/x' })).status,
    ).toBe(409);

    const events = (await api(founder, 'GET', `/api/workspaces/${workspaceId}/events?limit=500`))
      .body.events as { type: string; data: { taskId: string; machineId: string | null } }[];
    const started = events.find((e) => e.type === 'task.started' && e.data.taskId === s.id);
    expect(started!.data.machineId).toBe(s.machine.id);
  });

  it('refuses to reassign work to a machine without its required capabilities', async () => {
    await endAll();
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;
    const mac = (await machinesNow()).find((m) => m.name === 'mac')!;
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, { agents: PI.agents });
    await api(macKey, 'POST', `/api/machines/${mac.id}/heartbeat`, { agents: [] });

    const made = await api(founder, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Capability move',
      branch: 'kovan/capability-move',
      machine: pi.id,
      instructions: 'Move only to a capable machine.',
      machineHarness: 'claude-code',
      machineModel: 'sonnet',
    });
    expect(made.status).toBe(200);
    const taskId = made.body.task.id as string;

    const refused = await api(alice, 'POST', `/api/tasks/${taskId}/machine-reassign`, {
      machine: mac.id,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain('does not advertise claude-code');
    const unchanged = await api(founder, 'GET', `/api/tasks/${taskId}`);
    expect(unchanged.body.task.machine).toEqual({ id: pi.id, name: 'pi' });

    const retry = await api(alice, 'POST', `/api/tasks/${taskId}/machine-reassign`, {
      machine: pi.id,
    });
    expect(retry.status).toBe(200);
    expect(retry.body.task.machineRun).toMatchObject({ machineId: pi.id, attempt: 2 });
  });

  it("reassigns stalled work to another of the owner's machines", async () => {
    await endAll();
    const pi = (await machinesNow()).find((m) => m.name === 'pi')!;
    const mac = (await machinesNow()).find((m) => m.name === 'mac')!;
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    await api(macKey, 'POST', `/api/machines/${mac.id}/heartbeat`, {
      agents: [{ name: 'kovan', version: '0.9.0', ready: true, works: true, models: ['auto'] }],
    });

    const made = await start('Move me', pi.id);
    expect(made.status).toBe(200);
    const session = made.body.task;
    const beat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {});
    const run = beat.body.runs[0];
    await api(piKey, 'POST', `/api/machine-runs/${run.id}/claim`);
    await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'lane-1',
    });
    await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, { activeRuns: [run.id] });
    await api(piKey, 'PUT', `/api/tasks/${session.id}/checkout`, { path: '/home/pi/shop-wt' });

    // Live leased work cannot be moved: cancel or wait first, so a lane is never duplicated.
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${session.id}/machine-reassign`, {
          machine: mac.id,
        })
      ).status,
    ).toBe(409);

    // The pi sleeps or crashes: both machine presence and the run lease go stale.
    const expired = new Date(Date.now() - ONLINE_MS - 1000);
    await h.ctx.db
      .update(machineRuns)
      .set({ startedAt: expired, runHeartbeatAt: expired })
      .where(eq(machineRuns.id, run.id));
    await h.ctx.db.update(machines).set({ lastSeenAt: expired }).where(eq(machines.id, pi.id));
    expect((await machinesNow()).find((m) => m.name === 'pi')).toMatchObject({ online: false });

    // Only the machine's owner can move its work.
    expect(
      (
        await api(bob, 'POST', `/api/tasks/${session.id}/machine-reassign`, {
          machine: mac.id,
        })
      ).status,
    ).toBe(403);

    const moved = await api(alice, 'POST', `/api/tasks/${session.id}/machine-reassign`, {
      machine: mac.id,
    });
    expect(moved.status).toBe(200);
    expect(moved.body.task.machine).toEqual({ id: mac.id, name: 'mac' });
    expect(moved.body.task.worktreePath).toBeNull();
    expect(moved.body.task.machineRun).toMatchObject({
      machineId: mac.id,
      status: 'queued',
      attempt: 2,
      processId: null,
      error: null,
    });

    // When the old machine wakes it no longer receives the assignment, and its surviving
    // lane cannot report against work that now belongs to the replacement machine.
    expect((await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {})).body.runs).toEqual(
      [],
    );
    expect(
      (
        await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
          outcome: 'started',
          processId: 'lane-1',
        })
      ).status,
    ).toBe(403);
    const macBeat = await api(macKey, 'POST', `/api/machines/${mac.id}/heartbeat`, {});
    expect(macBeat.body.runs).toHaveLength(1);
    expect(macBeat.body.runs[0]).toMatchObject({
      id: run.id,
      status: 'queued',
      attempt: 2,
      instructions: 'Work on Move me.',
    });

    // A busy target refuses rather than oversubscribing its slots.
    const filler = await start('Filler', pi.id);
    expect(filler.status).toBe(200);
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${session.id}/machine-reassign`, {
          machine: pi.id,
        })
      ).status,
    ).toBe(409);
    // Reassigning back to the same machine is a retry in place: the run already holds its slot.
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${session.id}/machine-reassign`, {
          machine: mac.id,
        })
      ).status,
    ).toBe(200);
  });

  it('lets the newest healthy duplicate connector instance win and rejects older run identity', async () => {
    await endAll();
    const duplicate = {
      ...PI,
      name: 'duplicate-laptop',
      slots: 2,
      repos: [],
      agents: [{ name: 'kovan', version: '0.10.0', ready: true, works: true, models: ['auto'] }],
    };
    const first = await register(piKey, { ...duplicate, connectorInstanceId: 'instance-old' });
    expect(first.status).toBe(200);
    expect(first.body.connectorInstanceActive).toBe(true);
    expect(first.body.machine.activeConnectorInstanceId).toBe('instance-old');
    const machineId = first.body.machine.id as string;

    const made = await start('Duplicate connector work', machineId);
    expect(made.status).toBe(200);
    const taskId = made.body.task.id as string;
    const oldBeat = await api(piKey, 'POST', `/api/machines/${machineId}/heartbeat`, {
      connectorInstanceId: 'instance-old',
    });
    expect(oldBeat.body.connectorInstanceActive).toBe(true);
    expect(oldBeat.body.runs).toHaveLength(1);
    const run = oldBeat.body.runs[0];

    const newer = await register(piKey, { ...duplicate, connectorInstanceId: 'instance-new' });
    expect(newer.body.connectorInstanceActive).toBe(true);
    expect(newer.body.machine.activeConnectorInstanceId).toBe('instance-new');
    const losing = await api(piKey, 'POST', `/api/machines/${machineId}/heartbeat`, {
      connectorInstanceId: 'instance-old',
    });
    expect(losing.body.connectorInstanceActive).toBe(false);
    expect(losing.body.runs).toEqual([]);
    expect(
      (
        await api(piKey, 'POST', `/api/machine-runs/${run.id}/claim`, {
          connectorInstanceId: 'instance-old',
        })
      ).status,
    ).toBe(409);

    const winning = await api(piKey, 'POST', `/api/machines/${machineId}/heartbeat`, {
      connectorInstanceId: 'instance-new',
    });
    expect(winning.body.connectorInstanceActive).toBe(true);
    expect(winning.body.runs.map((r: { taskId: string }) => r.taskId)).toEqual([taskId]);
    const claimed = await api(piKey, 'POST', `/api/machine-runs/${run.id}/claim`, {
      connectorInstanceId: 'instance-new',
    });
    expect(claimed.status).toBe(200);
    expect(claimed.body.run.claimedInstanceId).toBe('instance-new');
    const started = await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
      outcome: 'started',
      processId: 'lane-new',
      connectorInstanceId: 'instance-new',
    });
    expect(started.status).toBe(200);

    const newest = await register(piKey, { ...duplicate, connectorInstanceId: 'instance-newest' });
    expect(newest.body.machine.activeConnectorInstanceId).toBe('instance-newest');
    expect(newest.body.runs).toEqual([]);
    expect(
      (
        await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
          outcome: 'cancelled',
          processId: 'lane-new',
          connectorInstanceId: 'instance-new',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(piKey, 'POST', `/api/machine-runs/${run.id}/report`, {
          outcome: 'failed',
          error: 'wrong instance',
          connectorInstanceId: 'instance-newest',
        })
      ).status,
    ).toBe(409);

    const expired = new Date(Date.now() - ONLINE_MS - 1000);
    await h.ctx.db
      .update(machineConnectorInstances)
      .set({ lastSeenAt: expired })
      .where(eq(machineConnectorInstances.instanceId, 'instance-newest'));
    const fallback = await api(piKey, 'POST', `/api/machines/${machineId}/heartbeat`, {
      connectorInstanceId: 'instance-new',
    });
    expect(fallback.body.connectorInstanceActive).toBe(true);
    expect(fallback.body.machine.activeConnectorInstanceId).toBe('instance-new');

    await api(alice, 'POST', `/api/tasks/${taskId}/end`, {});
    expect(
      (await api(alice, 'DELETE', `/api/workspaces/${workspaceId}/machines/${machineId}`)).status,
    ).toBe(200);

    const raced = { ...duplicate, name: 'race-laptop' };
    const [raceOld, raceNew] = await Promise.all([
      register(piKey, { ...raced, connectorInstanceId: 'instance-race-old' }),
      register(piKey, { ...raced, connectorInstanceId: 'instance-race-new' }),
    ]);
    expect(raceOld.status).toBe(200);
    expect(raceNew.status).toBe(200);
    expect(raceOld.body.machine.id).toBe(raceNew.body.machine.id);
    const raceOldBeat = await api(
      piKey,
      'POST',
      `/api/machines/${raceOld.body.machine.id}/heartbeat`,
      {
        connectorInstanceId: 'instance-race-old',
      },
    );
    const raceNewBeat = await api(
      piKey,
      'POST',
      `/api/machines/${raceOld.body.machine.id}/heartbeat`,
      {
        connectorInstanceId: 'instance-race-new',
      },
    );
    expect([
      raceOldBeat.body.connectorInstanceActive,
      raceNewBeat.body.connectorInstanceActive,
    ]).toContain(true);
    expect([
      raceOldBeat.body.connectorInstanceActive,
      raceNewBeat.body.connectorInstanceActive,
    ]).toContain(false);
    expect(raceOldBeat.body.machine.activeConnectorInstanceId).toBe(
      raceNewBeat.body.machine.activeConnectorInstanceId,
    );
    expect(
      (
        await api(
          alice,
          'DELETE',
          `/api/workspaces/${workspaceId}/machines/${raceOld.body.machine.id}`,
        )
      ).status,
    ).toBe(200);
  });

  it('are personal: only their owner can see or dispatch work to them', async () => {
    await endAll();
    const laptop = (
      await register(bob, {
        ...PI,
        name: 'bob-laptop',
        connectorVersion: 'desktop-0.1',
      })
    ).body.machine;
    expect(laptop).toMatchObject({
      access: 'personal',
      ownerName: 'bob',
      connectorVersion: 'desktop-0.1',
    });

    // Bob sees it; Alice and her integration key do not.
    expect(
      (await api(bob, 'GET', `/api/workspaces/${workspaceId}/machines`)).body.machines.map(
        (m: { name: string }) => m.name,
      ),
    ).toContain('bob-laptop');
    expect((await machinesNow()).map((m) => m.name)).not.toContain('bob-laptop');

    // Naming it explicitly does not let Alice's dispatch integration use Bob's machine.
    expect((await start('Not Bob', laptop.id)).status).toBe(404);
    // Bob can use it himself.
    const own = await start('Bob work', laptop.id, bob);
    expect(own.status).toBe(200);
    expect(own.body.task.machine).toEqual({ id: laptop.id, name: 'bob-laptop' });
    await api(bob, 'POST', `/api/tasks/${own.body.task.id}/end`, {});

    // Auto queues on the owner's own offline machines, but never falls back to someone else's
    // online personal machine, even when every machine Alice may use is offline.
    await h.ctx.db.update(machines).set({ lastSeenAt: new Date(Date.now() - ONLINE_MS - 1000) });
    await api(bob, 'POST', `/api/machines/${laptop.id}/heartbeat`, {});
    const fallback = await start('Auto respects ownership', 'auto');
    expect(fallback.status).toBe(200);
    expect(['pi', 'mac']).toContain(fallback.body.task.machine.name);
    await api(alice, 'POST', `/api/tasks/${fallback.body.task.id}/end`, {});

    // An ordinary member manages their own machine even though they cannot manage workspace settings.
    expect(
      (await api(bob, 'DELETE', `/api/workspaces/${workspaceId}/machines/${laptop.id}`)).status,
    ).toBe(200);
  });
});
