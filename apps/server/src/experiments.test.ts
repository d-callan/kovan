import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { machineRuns, orgMembers, tasks as sessionRows } from './db/schema.js';
import { auth, connect, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: { token: string; id: string; orgId: string };
let member: { token: string; id: string };
let collaborator: { token: string; id: string };
let outsider: { token: string; id: string };
let experimentsWorkspaceId: string;
let otherWorkspaceId: string;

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

async function login(code: string, providerUserId: string, email: string) {
  return oauthLogin(h, 'github', code, {
    providerUserId,
    login: code,
    name: code[0]!.toUpperCase() + code.slice(1),
    email,
    emailVerified: true,
  });
}

beforeAll(async () => {
  h = await startHarness();
  const a = await login('alice', '1', 'alice@example.com');
  alice = { token: a.token, id: a.user.id, orgId: '' };
  alice.orgId = (await api(alice.token, 'GET', '/api/me')).body.orgs[0].id;
  const m = await login('member', '2', 'member@example.com');
  member = { token: m.token, id: m.user.id };
  const c = await login('collaborator', '3', 'collaborator@example.com');
  collaborator = { token: c.token, id: c.user.id };
  const o = await login('outsider', '4', 'outsider@example.com');
  outsider = { token: o.token, id: o.user.id };

  await h.ctx.db.insert(orgMembers).values([
    { orgId: alice.orgId, userId: member.id, role: 'member' },
    { orgId: alice.orgId, userId: collaborator.id, role: 'collaborator' },
  ]);

  const experimentsRepo = await api(alice.token, 'POST', '/api/workspaces', {
    orgId: alice.orgId,
    name: 'experiments',
    repoUrl: 'github.com/acme/experiments',
  });
  expect(experimentsRepo.status).toBe(201);
  experimentsWorkspaceId = experimentsRepo.body.workspace.id;

  const otherOrg = await api(outsider.token, 'POST', '/api/orgs', { name: 'Other lab' });
  expect(otherOrg.status).toBe(200);
  const other = await api(outsider.token, 'POST', '/api/workspaces', {
    orgId: otherOrg.body.org.id,
    name: 'other experiments',
    repoUrl: 'github.com/acme/other-experiments',
  });
  expect(other.status).toBe(201);
  otherWorkspaceId = other.body.workspace.id;
});

afterAll(async () => {
  await h.close();
});

describe('experiments repository configuration', () => {
  it('is organization settings, validates repository-backed same-organization workspaces, and gates creation', async () => {
    const before = await api(alice.token, 'GET', `/api/orgs/${alice.orgId}`);
    expect(before.body.org.experimentsWorkspaceId).toBeNull();

    const premature = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/experiments`, {
      title: 'Selection from alignment',
    });
    expect(premature.status).toBe(409);

    expect(
      (
        await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
          experimentsWorkspaceId: otherWorkspaceId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(member.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
          experimentsWorkspaceId,
        })
      ).status,
    ).toBe(403);

    const noRepo = await api(alice.token, 'POST', '/api/workspaces', {
      orgId: alice.orgId,
      name: 'no repository',
      repoUrl: null,
    });
    expect(noRepo.status).toBe(201);
    expect(
      (
        await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
          experimentsWorkspaceId: noRepo.body.workspace.id,
        })
      ).status,
    ).toBe(400);

    const configured = await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
      experimentsWorkspaceId,
    });
    expect(configured.status).toBe(200);
    expect(configured.body.org.experimentsWorkspaceId).toBe(experimentsWorkspaceId);
  });
});

describe('experiment object, access, and conversation', () => {
  let experimentId: string;

  it('creates an organization-scoped experiment with a stable free-form directory', async () => {
    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/experiments`, {
      title: 'Can we detect selection?',
      summary: 'Look for selection pressure in alignment trajectories.',
    });
    expect(created.status).toBe(201);
    experimentId = created.body.experiment.id;
    expect(created.body.experiment).toMatchObject({
      orgId: alice.orgId,
      experimentsWorkspaceId,
      title: 'Can we detect selection?',
      status: 'active',
      access: 'owner',
      canManage: true,
    });
    expect(created.body.experiment.directory).toMatch(/^can-we-detect-selection-[0-9a-f]{8}$/);

    const participants = await api(
      alice.token,
      'GET',
      `/api/experiments/${experimentId}/participants`,
    );
    expect(participants.body.participants).toEqual([
      expect.objectContaining({ userId: alice.id, role: 'owner' }),
    ]);
  });

  it('makes full organization membership implicit but keeps collaborators explicit', async () => {
    const asMember = await api(member.token, 'GET', `/api/experiments/${experimentId}`);
    expect(asMember.status).toBe(200);
    expect(asMember.body.experiment).toMatchObject({ access: 'organization', canManage: false });

    expect((await api(collaborator.token, 'GET', `/api/experiments/${experimentId}`)).status).toBe(
      404,
    );
    expect(
      (
        await api(collaborator.token, 'POST', `/api/orgs/${alice.orgId}/experiments`, {
          title: 'Not allowed',
        })
      ).status,
    ).toBe(403);

    const added = await api(alice.token, 'POST', `/api/experiments/${experimentId}/participants`, {
      userId: collaborator.id,
      role: 'participant',
    });
    expect(added.status).toBe(201);
    const asCollaborator = await api(collaborator.token, 'GET', `/api/experiments/${experimentId}`);
    expect(asCollaborator.status).toBe(200);
    expect(asCollaborator.body.experiment).toMatchObject({
      access: 'participant',
      canManage: false,
    });

    const list = await api(collaborator.token, 'GET', `/api/orgs/${alice.orgId}/experiments`);
    expect(list.body.experiments.map((d: { id: string }) => d.id)).toEqual([experimentId]);
  });

  it('hides experiments outside the organization and constrains participant management', async () => {
    expect((await api(outsider.token, 'GET', `/api/experiments/${experimentId}`)).status).toBe(404);
    expect((await api(outsider.token, 'GET', `/api/orgs/${alice.orgId}/experiments`)).status).toBe(
      404,
    );

    expect(
      (
        await api(member.token, 'POST', `/api/experiments/${experimentId}/participants`, {
          userId: outsider.id,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(alice.token, 'POST', `/api/experiments/${experimentId}/participants`, {
          userId: outsider.id,
        })
      ).status,
    ).toBe(404);

    const participantRows = await api(
      collaborator.token,
      'GET',
      `/api/experiments/${experimentId}/participants`,
    );
    expect(participantRows.status).toBe(200);
    expect(
      participantRows.body.participants.every((p: { email: string | null }) => p.email === null),
    ).toBe(true);
  });

  it('lets only managers edit metadata and lifecycle', async () => {
    expect(
      (
        await api(member.token, 'PATCH', `/api/experiments/${experimentId}`, {
          title: 'Member edit',
        })
      ).status,
    ).toBe(403);
    expect(
      (await api(collaborator.token, 'POST', `/api/experiments/${experimentId}/archive`)).status,
    ).toBe(403);

    const updated = await api(alice.token, 'PATCH', `/api/experiments/${experimentId}`, {
      title: 'Detecting selection',
      summary: 'A sharper question.',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.experiment).toMatchObject({
      title: 'Detecting selection',
      summary: 'A sharper question.',
      directory: expect.stringMatching(/^can-we-detect-selection-/),
    });

    const archived = await api(alice.token, 'POST', `/api/experiments/${experimentId}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.experiment.status).toBe('archived');
    expect(archived.body.experiment.archivedAt).not.toBeNull();

    expect(
      (
        await api(member.token, 'POST', `/api/experiments/${experimentId}/messages`, {
          body: 'Can we continue while archived?',
        })
      ).status,
    ).toBe(409);

    const reopened = await api(alice.token, 'POST', `/api/experiments/${experimentId}/reopen`);
    expect(reopened.status).toBe(200);
    expect(reopened.body.experiment).toMatchObject({ status: 'active', archivedAt: null });
  });

  it('keeps a durable conversation visible to everyone with experiment access', async () => {
    expect(
      (await api(outsider.token, 'GET', `/api/experiments/${experimentId}/messages`)).status,
    ).toBe(404);
    const first = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: 'What evidence would change our minds?',
    });
    expect(first.status).toBe(201);
    const second = await api(member.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: 'A null result on the simplest alignment probes.',
    });
    expect(second.status).toBe(201);
    const messages = await api(
      collaborator.token,
      'GET',
      `/api/experiments/${experimentId}/messages`,
    );
    expect(messages.status).toBe(200);
    expect(messages.body.messages.map((m: { body: string }) => m.body)).toEqual([
      'What evidence would change our minds?',
      'A null result on the simplest alignment probes.',
    ]);
    expect(messages.body.messages[1]).toMatchObject({ userId: member.id, name: 'Member' });
  });

  it('aggregates the experiment home without imposing notes, questions, decisions, proposals, or run schemas', async () => {
    const home = await api(member.token, 'GET', `/api/experiments/${experimentId}/home`);
    expect(home.status).toBe(200);
    expect(home.body.experiment).toMatchObject({ id: experimentId, access: 'organization' });
    expect(home.body.participants.length).toBeGreaterThan(0);
    expect(home.body.messages).toHaveLength(2);
    expect(home.body.agentRequests).toEqual([]);
    expect(home.body.note).toBeUndefined();
    expect(home.body.questions).toBeUndefined();
    expect(home.body.decisions).toBeUndefined();
    expect(home.body.experimentProposals).toBeUndefined();
    expect(home.body.experimentRuns).toBeUndefined();
    expect((await api(outsider.token, 'GET', `/api/experiments/${experimentId}/home`)).status).toBe(
      404,
    );
  });

  it('fans experiment conversation and invalidations out only to authorized users', async () => {
    const listener = await connect(h, member.token);
    const blocked = await connect(h, outsider.token);
    await listener.waitFor((m) => m.type === 'welcome');
    await blocked.waitFor((m) => m.type === 'welcome');

    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/experiments`, {
      title: 'Realtime creation shelf',
    });
    expect(created.status).toBe(201);
    const creation = await listener.waitFor(
      (m) => m.type === 'experiment.changed' && m['experimentId'] === created.body.experiment.id,
    );
    expect(creation['artifact']).toBe('experiment');

    const posted = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: 'Realtime should carry this line.',
    });
    expect(posted.status).toBe(201);
    const live = await listener.waitFor((m) => m.type === 'experiment.message');
    expect(live['message']).toMatchObject({ body: 'Realtime should carry this line.' });

    const archived = await api(alice.token, 'POST', `/api/experiments/${experimentId}/archive`);
    expect(archived.status).toBe(200);
    const invalidation = await listener.waitFor(
      (m) =>
        m.type === 'experiment.changed' &&
        m['artifact'] === 'experiment' &&
        m['experimentId'] === experimentId,
    );
    expect(invalidation['experimentId']).toBe(experimentId);
    expect(blocked.messages.some((m) => m.type.startsWith('experiment.'))).toBe(false);
    await api(alice.token, 'POST', `/api/experiments/${experimentId}/reopen`);
    listener.close();
    blocked.close();
  });

  it('does not let workspace-scoped service credentials widen into organization experiments', async () => {
    const experiments = await api(alice.token, 'GET', `/api/orgs/${alice.orgId}/experiments`);
    const experimentId = experiments.body.experiments[0].id as string;
    const workspaceKey = await api(
      alice.token,
      'POST',
      `/api/workspaces/${experimentsWorkspaceId}/api-keys`,
      { name: 'experiments machine key', scopes: ['read', 'machine'] },
    );
    expect(workspaceKey.status).toBe(200);
    expect(
      (await api(workspaceKey.body.token, 'GET', `/api/experiments/${experimentId}`)).status,
    ).toBe(404);

    const orgKey = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/api-keys`, {
      name: 'organization reader',
      scopes: ['read'],
    });
    expect(orgKey.status).toBe(200);
    const asOrgKey = await api(orgKey.body.token, 'GET', `/api/experiments/${experimentId}`);
    expect(asOrgKey.status).toBe(200);
    expect(asOrgKey.body.experiment.access).toBe('owner');
  });

  it('protects the last owner while allowing participants to leave', async () => {
    expect(
      (
        await api(alice.token, 'POST', `/api/experiments/${experimentId}/participants`, {
          userId: alice.id,
          role: 'participant',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(
          alice.token,
          'DELETE',
          `/api/experiments/${experimentId}/participants/${alice.id}`,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await api(
          collaborator.token,
          'DELETE',
          `/api/experiments/${experimentId}/participants/${collaborator.id}`,
        )
      ).status,
    ).toBe(200);
    expect((await api(collaborator.token, 'GET', `/api/experiments/${experimentId}`)).status).toBe(
      404,
    );
    const readd = await api(alice.token, 'POST', `/api/experiments/${experimentId}/participants`, {
      userId: collaborator.id,
      role: 'participant',
    });
    expect(readd.status).toBe(201);
  });
});

describe('experiment agents', () => {
  it('dispatches mentioned agents into the free-form directory and posts replies back', async () => {
    const experiments = await api(alice.token, 'GET', `/api/orgs/${alice.orgId}/experiments`);
    const experimentId = experiments.body.experiments.find(
      (x: { title: string }) => x.title === 'Detecting selection',
    ).id as string;
    const agent = await api(
      alice.token,
      'POST',
      `/api/workspaces/${experimentsWorkspaceId}/agents`,
      {
        name: 'Experiment Skeptic',
        model: 'default',
        instructions: 'Attack weak research assumptions.',
      },
    );
    expect(agent.status).toBeLessThan(300);
    const machineKey = (
      await api(alice.token, 'POST', `/api/workspaces/${experimentsWorkspaceId}/api-keys`, {
        name: 'experiment-laptop',
        scopes: ['machine'],
      })
    ).body.token as string;
    const machine = await api(
      machineKey,
      'POST',
      `/api/workspaces/${experimentsWorkspaceId}/machines`,
      {
        name: 'experiment-laptop',
        platform: 'linux-x64',
        slots: 2,
        agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
        repos: [{ remote: 'github.com/acme/experiments', path: '/home/alice/experiments' }],
      },
    );
    expect(machine.status).toBe(200);
    const wrongRepo = await api(
      machineKey,
      'POST',
      `/api/workspaces/${experimentsWorkspaceId}/machines`,
      {
        name: 'wrong-repo-laptop',
        platform: 'linux-x64',
        slots: 2,
        agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
        repos: [{ remote: 'github.com/acme/not-the-experiments-repo', path: '/home/alice/other' }],
      },
    );
    expect(wrongRepo.status).toBe(200);

    const mention = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: '@Experiment Skeptic please write a small probe script in this experiment and run it.',
    });
    expect(mention.status).toBe(201);
    await new Promise((r) => setTimeout(r, 400));

    const heartbeat = await api(
      machineKey,
      'POST',
      `/api/machines/${machine.body.machine.id}/heartbeat`,
      { slots: 2 },
    );
    expect(heartbeat.status).toBe(200);
    const handed = heartbeat.body.runs as { id: string; instructions?: string }[];
    expect(handed.length).toBeGreaterThan(0);
    expect(handed[0]!.instructions).toContain('write a small probe script');
    expect(handed[0]!.instructions).toContain('deliberately unstructured');
    expect(handed[0]!.instructions).toContain(
      'You may read, write, edit, and run things inside that directory',
    );
    expect(handed[0]!.instructions).toContain('Attack weak research assumptions');

    const [runRow] = await h.ctx.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.id, handed[0]!.id));
    const [session] = await h.ctx.db
      .select()
      .from(sessionRows)
      .where(eq(sessionRows.id, runRow!.taskId));
    expect(runRow).toMatchObject({ machineId: machine.body.machine.id });
    expect(session).toMatchObject({ experimentId, kind: 'planning' });
    expect(session).toBeDefined();
    expect(session!.branch).toMatch(/^experiment\/can-we-detect-selection-/);

    await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: '@Experiment Skeptic add a README explaining how to reproduce it.',
    });
    await new Promise((r) => setTimeout(r, 400));
    const sessionsForAgent = await h.ctx.db
      .select()
      .from(sessionRows)
      .where(eq(sessionRows.experimentId, experimentId));
    expect(sessionsForAgent.filter((x) => x.status === 'active')).toHaveLength(1);

    expect((await api(machineKey, 'POST', `/api/machine-runs/${handed[0]!.id}/claim`)).status).toBe(
      200,
    );
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${handed[0]!.id}/report`, {
          outcome: 'started',
          processId: 'experiment-process',
        })
      ).status,
    ).toBe(200);
    const replied = await api(machineKey, 'POST', `/api/machine-runs/${handed[0]!.id}/reply`, {
      text: 'I wrote probe.py and recorded the output in results.txt.',
    });
    expect(replied.status).toBe(201);
    expect(replied.body.message).toMatchObject({
      experimentId,
      userId: agent.body.agent.id,
      body: 'I wrote probe.py and recorded the output in results.txt.',
    });
    const messages = await api(member.token, 'GET', `/api/experiments/${experimentId}/messages`);
    expect(
      messages.body.messages.some((m: { body: string }) => m.body.includes('results.txt')),
    ).toBe(true);

    const foreign = await api(member.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: '@Experiment Skeptic can you review the result too?',
    });
    expect(foreign.status).toBe(201);
    await new Promise((r) => setTimeout(r, 400));
    const requests = await api(
      alice.token,
      'GET',
      `/api/experiments/${experimentId}/agent-requests`,
    );
    const pending = requests.body.requests.find(
      (r: { status: string; mine: boolean }) => r.status === 'pending' && r.mine,
    );
    expect(pending).toBeTruthy();
    expect(
      (await api(outsider.token, 'GET', `/api/experiments/${experimentId}/agent-requests`)).status,
    ).toBe(404);
    const approved = await api(
      alice.token,
      'POST',
      `/api/experiment-agent-requests/${pending.id}/answer`,
      { approve: true },
    );
    expect(approved.status).toBe(200);
    const instructions = await h.ctx.db
      .select({ instructions: machineRuns.instructions })
      .from(machineRuns);
    expect(instructions.some((r) => r.instructions?.includes('review the result too?'))).toBe(true);
  });

  it('does not delete the experiments workspace out from under experiment history', async () => {
    expect(
      (await api(alice.token, 'DELETE', `/api/workspaces/${experimentsWorkspaceId}`)).status,
    ).toBe(409);
  });
});
