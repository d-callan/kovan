import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { machines } from './db/schema.js';
import { ONLINE_MS } from './machines.js';
import { auth, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: string; // owner
let bob: string; // another owner
let eve: string; // not a member
let workspaceId: string;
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
  api(as, 'POST', `/api/workspaces/${workspaceId}/sessions`, {
    title,
    branch: `kovan/${title.toLowerCase().replace(/\W+/g, '-')}`,
    ...(machine === undefined ? {} : { machine }),
  });
const machinesNow = async () =>
  (await api(founder, 'GET', `/api/workspaces/${workspaceId}/machines`)).body.machines as {
    id: string;
    name: string;
    online: boolean;
    running: number;
    slots: number;
  }[];

async function until<T>(read: () => Promise<T>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Frees every machine's slots: ends what runs. */
async function endAll() {
  const live = (await api(founder, 'GET', `/api/workspaces/${workspaceId}/sessions`)).body
    .sessions as { id: string }[];
  for (const s of live) await api(alice, 'POST', `/api/sessions/${s.id}/end`, {});
}

const PI = {
  name: 'pi',
  platform: 'linux-arm64',
  slots: 1,
  agents: [
    { name: 'kovan', version: '0.9.0', ready: true },
    { name: 'claude', version: '2.1.0', ready: true },
  ],
  repos: [{ remote: 'git@github.com:acme/shop.git', path: '/home/pi/shop' }],
};

beforeAll(async () => {
  h = await startHarness();
  alice = (await oauthLogin(h, 'github', 'alice', { providerUserId: '1', login: 'alice' })).token;
  bob = (await oauthLogin(h, 'github', 'bob', { providerUserId: '2', login: 'bob' })).token;
  eve = (await oauthLogin(h, 'github', 'eve', { providerUserId: '9', login: 'eve' })).token;
  const orgId = (await api(alice, 'GET', '/api/me')).body.orgs[0].id;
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
    expect(own.body.session.machine).toEqual({ id: laptop.id, name: 'bob-laptop' });
    await api(bob, 'POST', `/api/sessions/${own.body.session.id}/end`, {});

    // Auto never falls back to someone else's online personal machine, even when every machine
    // Alice may use is offline.
    await h.ctx.db.update(machines).set({ lastSeenAt: new Date(Date.now() - ONLINE_MS - 1000) });
    await api(bob, 'POST', `/api/machines/${laptop.id}/heartbeat`, {});
    expect((await start('Auto respects ownership', 'auto')).status).toBe(409);

    // An ordinary member manages their own machine even though they cannot manage workspace settings.
    expect(
      (await api(bob, 'DELETE', `/api/workspaces/${workspaceId}/machines/${laptop.id}`)).status,
    ).toBe(200);
  });
});
afterAll(async () => {
  await h.close();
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
    expect(own.body.session.machine).toEqual({ id: laptop.id, name: 'bob-laptop' });
    await api(bob, 'POST', `/api/sessions/${own.body.session.id}/end`, {});

    // Auto never falls back to someone else's online personal machine, even when every machine
    // Alice may use is offline.
    await h.ctx.db.update(machines).set({ lastSeenAt: new Date(Date.now() - ONLINE_MS - 1000) });
    await api(bob, 'POST', `/api/machines/${laptop.id}/heartbeat`, {});
    expect((await start('Auto respects ownership', 'auto')).status).toBe(409);

    // An ordinary member manages their own machine even though they cannot manage workspace settings.
    expect(
      (await api(bob, 'DELETE', `/api/workspaces/${workspaceId}/machines/${laptop.id}`)).status,
    ).toBe(200);
  });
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

  it('take work by id or "auto", within their slots and only when online', async () => {
    const pi = (await machinesNow())[0]!;
    // A session without a machine is a desktop's, as before.
    expect((await start('Desktop')).body.session).toMatchObject({ machine: null });

    const first = await start('Cart total', 'auto');
    expect(first.status).toBe(200);
    expect(first.body.session.machine).toEqual({ id: pi.id, name: 'pi' });
    expect((await machinesNow())[0]).toMatchObject({ running: 1, slots: 1 });
    const beat = await api(piKey, 'POST', `/api/machines/${pi.id}/heartbeat`, {
      connectorVersion: 'connector-test',
    });
    expect(beat.body.machine.connectorVersion).toBe('connector-test');
    expect(beat.body.work).toEqual([{ sessionId: first.body.session.id }]);
    // Its one slot is taken.
    const busy = await start('Second', 'auto');
    expect(busy.status).toBe(409);
    expect(busy.body.error.message).toMatch(/busy/);
    expect((await start('Second', pi.id)).status).toBe(409);

    // A second machine holding the repository takes the next one.
    const mac = (
      await register(macKey, {
        name: 'mac',
        platform: 'darwin-arm64',
        slots: 2,
        repos: [{ remote: 'https://github.com/acme/shop', path: '/Users/me/shop' }],
      })
    ).body.machine;
    expect((await start('Second', 'auto')).body.session.machine.name).toBe('mac');

    // Three missed reports: offline, and not chosen.
    await h.ctx.db
      .update(machines)
      .set({ lastSeenAt: new Date(Date.now() - ONLINE_MS - 1000) })
      .where(eq(machines.id, mac.id));
    expect((await machinesNow()).find((m) => m.name === 'mac')!.online).toBe(false);
    const offline = await start('Third', mac.id);
    expect(offline.status).toBe(409);
    expect(offline.body.error.message).toMatch(/offline/);
    const none = await start('Third', 'auto');
    expect(none.status).toBe(409);
    await api(macKey, 'POST', `/api/machines/${mac.id}/heartbeat`, {});
    expect((await start('Third', 'auto')).body.session.machine.name).toBe('mac');

    // Nobody outside the workspace learns anything about its machines.
    const outside = await start('Peek', 'auto', eve);
    expect(outside.status).toBe(404);
  });

  it('say where their checkout is, and that shows on the session and in events', async () => {
    await endAll();
    const s = (await start('Checkout', 'auto')).body.session;
    const mine = s.machine.name === 'pi' ? piKey : macKey;
    const other = mine === piKey ? macKey : piKey;
    expect(
      (await api(other, 'PUT', `/api/sessions/${s.id}/checkout`, { path: '/tmp/x' })).status,
    ).toBe(403);
    const set = await api(mine, 'PUT', `/api/sessions/${s.id}/checkout`, {
      path: '/srv/work/shop-checkout',
    });
    expect(set.status).toBe(200);
    const view = (await api(founder, 'GET', `/api/sessions/${s.id}`)).body.session;
    expect(view).toMatchObject({ machine: s.machine, worktreePath: '/srv/work/shop-checkout' });
    const desktop = (await start('Plain')).body.session;
    expect(
      (await api(mine, 'PUT', `/api/sessions/${desktop.id}/checkout`, { path: '/x' })).status,
    ).toBe(409);

    const events = (await api(founder, 'GET', `/api/workspaces/${workspaceId}/events?limit=500`))
      .body.events as { type: string; data: { sessionId: string; machineId: string | null } }[];
    const started = events.find((e) => e.type === 'session.started' && e.data.sessionId === s.id);
    expect(started!.data.machineId).toBe(s.machine.id);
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
    expect(own.body.session.machine).toEqual({ id: laptop.id, name: 'bob-laptop' });
    await api(bob, 'POST', `/api/sessions/${own.body.session.id}/end`, {});

    // Auto never falls back to someone else's online personal machine, even when every machine
    // Alice may use is offline.
    await h.ctx.db.update(machines).set({ lastSeenAt: new Date(Date.now() - ONLINE_MS - 1000) });
    await api(bob, 'POST', `/api/machines/${laptop.id}/heartbeat`, {});
    expect((await start('Auto respects ownership', 'auto')).status).toBe(409);

    // An ordinary member manages their own machine even though they cannot manage workspace settings.
    expect(
      (await api(bob, 'DELETE', `/api/workspaces/${workspaceId}/machines/${laptop.id}`)).status,
    ).toBe(200);
  });
});
