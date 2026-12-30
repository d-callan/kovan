import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  machineRuns,
  machineRunQueue,
  machines,
  orgMembers,
  projects,
  tasks as sessionRows,
  workspaceMembers,
} from './db/schema.js';
import { auth, connect, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: { token: string; id: string; orgId: string };
let member: { token: string; id: string };
let collaborator: { token: string; id: string };
let outsider: { token: string; id: string };
let agentOwner: { token: string; id: string };
let experimentsWorkspaceId: string;
let personaWorkspaceId: string;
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
  const ao = await login('agentowner', '5', 'agentowner@example.com');
  agentOwner = { token: ao.token, id: ao.user.id };

  await h.ctx.db.insert(orgMembers).values([
    { orgId: alice.orgId, userId: member.id, role: 'member' },
    { orgId: alice.orgId, userId: collaborator.id, role: 'collaborator' },
    { orgId: alice.orgId, userId: agentOwner.id, role: 'collaborator' },
  ]);

  const experimentsRepo = await api(alice.token, 'POST', '/api/workspaces', {
    orgId: alice.orgId,
    name: 'experiments',
    repoUrl: 'github.com/acme/experiments',
  });
  expect(experimentsRepo.status).toBe(201);
  experimentsWorkspaceId = experimentsRepo.body.workspace.id;

  const personaRepo = await api(alice.token, 'POST', '/api/workspaces', {
    orgId: alice.orgId,
    name: 'personas',
    repoUrl: 'github.com/acme/personas',
  });
  expect(personaRepo.status).toBe(201);
  personaWorkspaceId = personaRepo.body.workspace.id;
  await h.ctx.db.insert(workspaceMembers).values({
    workspaceId: personaWorkspaceId,
    userId: agentOwner.id,
    role: 'editor',
  });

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

    // Repository discovery for machine connectors is organization-scoped even while legacy
    // workspace membership remains narrow: a full member can find and bind the experiments repo.
    const memberWorkspaces = await api(member.token, 'GET', '/api/workspaces');
    expect(memberWorkspaces.status).toBe(200);
    expect(memberWorkspaces.body.workspaces).toContainEqual(
      expect.objectContaining({ id: experimentsWorkspaceId, role: 'viewer' }),
    );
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
    expect(home.body.repository).toMatchObject({
      repoUrl: 'github.com/acme/experiments',
      defaultBranch: 'main',
      branch: `experiment/${home.body.experiment.directory}`,
      branchUrl: `https://github.com/acme/experiments/tree/experiment/${home.body.experiment.directory}`,
      compareUrl: `https://github.com/acme/experiments/compare/main...experiment/${home.body.experiment.directory}`,
    });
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
    // The persona is configured in another repository workspace of the same organization:
    // experiment discovery must not be confined to whichever workspace currently hosts the repo.
    const agent = await api(alice.token, 'POST', `/api/workspaces/${personaWorkspaceId}/agents`, {
      name: 'Experiment Skeptic',
      model: 'default',
      instructions: 'Attack weak research assumptions.',
    });
    expect(agent.status).toBeLessThan(300);
    const impossible = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: '@Experiment Skeptic try before any machine is ready.',
    });
    expect(impossible.status).toBe(201);
    await new Promise((r) => setTimeout(r, 400));
    const failureMessages = await api(
      alice.token,
      'GET',
      `/api/experiments/${experimentId}/messages`,
    );
    expect(
      failureMessages.body.messages.some((m: { body: string }) =>
        m.body.includes('Kovan could not start this experiment work'),
      ),
    ).toBe(true);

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
    await new Promise((r) => setTimeout(r, 500));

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
    const [containment] = await h.ctx.db
      .select()
      .from(projects)
      .where(eq(projects.id, session!.projectId));
    expect(containment).toMatchObject({
      isDefault: false,
      isSystem: true,
      name: 'Experiment execution (internal)',
    });
    expect((await api(collaborator.token, 'GET', `/api/tasks/${session!.id}`)).status).toBe(404);
    expect((await api(member.token, 'GET', `/api/tasks/${session!.id}`)).status).toBe(404);
    // The executor's owner can use execution transport while the run is active; other
    // participants and unrelated credentials cannot widen into the internal room through it.
    expect((await api(alice.token, 'GET', `/api/tasks/${session!.id}`)).status).toBe(200);
    expect((await api(machineKey, 'GET', `/api/tasks/${session!.id}`)).status).toBe(200);
    const readOnlyKey = (
      await api(alice.token, 'POST', `/api/workspaces/${experimentsWorkspaceId}/api-keys`, {
        name: 'read-only-containment-probe',
        scopes: ['read'],
      })
    ).body.token as string;
    expect((await api(readOnlyKey, 'GET', `/api/tasks/${session!.id}`)).status).toBe(404);

    // The internal system project is not merely renamed: it is absent from project and
    // workspace task surfaces, even for people who can otherwise see that workspace.
    const projectList = await api(
      alice.token,
      'GET',
      `/api/workspaces/${experimentsWorkspaceId}/projects`,
    );
    expect(projectList.status).toBe(200);
    expect(projectList.body.projects.map((x: { id: string }) => x.id)).not.toContain(
      session!.projectId,
    );
    expect((await api(alice.token, 'GET', `/api/projects/${session!.projectId}`)).status).toBe(404);
    const workspaceTasks = await api(
      alice.token,
      'GET',
      `/api/workspaces/${experimentsWorkspaceId}/tasks`,
    );
    expect(workspaceTasks.body.tasks.map((x: { id: string }) => x.id)).not.toContain(session!.id);
    const serviceWorkspaceTasks = await api(
      readOnlyKey,
      'GET',
      `/api/workspaces/${experimentsWorkspaceId}/tasks`,
    );
    expect(serviceWorkspaceTasks.body.tasks.map((x: { id: string }) => x.id)).not.toContain(
      session!.id,
    );

    // A workspace subscriber must not receive execution room events merely because the
    // execution lease needs workspace/machine transport internally.
    const roomListener = await connect(h, member.token);
    await roomListener.waitFor((m) => m.type === 'welcome');
    roomListener.send({ type: 'subscribe', workspaceId: experimentsWorkspaceId });
    await roomListener.waitFor(
      (m) => m.type === 'subscribed' && m['workspaceId'] === experimentsWorkspaceId,
    );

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
    await new Promise((r) => setTimeout(r, 400));
    expect(
      roomListener.messages.some(
        (m) =>
          m.type === 'task' &&
          typeof m['task'] === 'object' &&
          m['task'] !== null &&
          (m['task'] as { id?: string }).id === session!.id,
      ),
    ).toBe(false);
    roomListener.close();

    const foreign = await api(member.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: '@Experiment Skeptic can you review the result too?',
    });
    expect(foreign.status).toBe(201);
    const duplicate = await api(member.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: '@Experiment Skeptic and please keep the criticism concrete.',
    });
    expect(duplicate.status).toBe(201);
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
      requests.body.requests.filter(
        (r: { status: string; agentName: string }) =>
          r.status === 'pending' && r.agentName === 'Experiment Skeptic',
      ),
    ).toHaveLength(1);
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
    const queuedInstructions = await h.ctx.db
      .select({ instructions: machineRunQueue.instructions })
      .from(machineRunQueue);
    expect(
      [...instructions, ...queuedInstructions].some((r) =>
        r.instructions?.includes('review the result too?'),
      ),
    ).toBe(true);
  });

  it('queues mentions for a busy agent in FIFO order instead of overwriting them', async () => {
    const experiments = await api(alice.token, 'GET', `/api/orgs/${alice.orgId}/experiments`);
    const experimentId = experiments.body.experiments.find(
      (x: { title: string }) => x.title === 'Detecting selection',
    ).id as string;
    const agent = await api(alice.token, 'POST', `/api/workspaces/${personaWorkspaceId}/agents`, {
      name: 'Queue Bot',
      model: 'default',
      instructions: 'Investigate one request at a time.',
    });
    expect(agent.status).toBeLessThan(300);
    const machineKey = (
      await api(alice.token, 'POST', `/api/workspaces/${experimentsWorkspaceId}/api-keys`, {
        name: 'queue-laptop',
        scopes: ['machine'],
      })
    ).body.token as string;
    const machine = await api(
      machineKey,
      'POST',
      `/api/workspaces/${experimentsWorkspaceId}/machines`,
      {
        name: 'queue-laptop',
        platform: 'linux-x64',
        slots: 1,
        agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
        repos: [{ remote: 'github.com/acme/experiments', path: '/home/alice/experiments' }],
      },
    );
    expect(machine.status).toBe(200);

    const mention = async (text: string) => {
      const posted = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
        body: `@Queue Bot ${text}`,
      });
      expect(posted.status).toBe(201);
      await new Promise((r) => setTimeout(r, 150));
    };
    const fifoRuns = async () =>
      (await h.ctx.db.select().from(machineRuns)).filter(
        (r) =>
          r.instructions?.includes('fifo-probe') &&
          ['queued', 'claimed', 'running'].includes(r.status),
      );
    const fifoQueued = async () =>
      (await h.ctx.db.select().from(machineRunQueue)).filter((r) =>
        r.instructions.includes('fifo-probe'),
      );
    const finishRun = async (runId: string, text: string) => {
      expect((await api(machineKey, 'POST', `/api/machine-runs/${runId}/claim`)).status).toBe(200);
      expect(
        (
          await api(machineKey, 'POST', `/api/machine-runs/${runId}/report`, {
            outcome: 'started',
            processId: `fifo-${runId}`,
          })
        ).status,
      ).toBe(200);
      expect(
        (await api(machineKey, 'POST', `/api/machine-runs/${runId}/reply`, { text })).status,
      ).toBe(201);
    };

    await mention('fifo-probe alpha.');
    await mention('fifo-probe beta.');
    await mention('fifo-probe gamma.');
    await new Promise((r) => setTimeout(r, 300));

    let open = await fifoRuns();
    expect(open).toHaveLength(1);
    expect(open[0]!.instructions).toContain('fifo-probe alpha');
    expect(open[0]!.instructions).not.toContain('fifo-probe beta');
    expect(open[0]!.instructions).not.toContain('fifo-probe gamma');
    expect(await fifoQueued()).toHaveLength(2);
    const home = await api(alice.token, 'GET', `/api/experiments/${experimentId}/home`);
    const queueStatus = home.body.execution.agents.find(
      (x: { agentName: string }) => x.agentName === 'Queue Bot',
    );
    expect(queueStatus).toMatchObject({
      state: 'queued',
      queuedMentions: 2,
      machineName: 'queue-laptop',
      publication: { state: 'unknown' },
    });
    expect(home.body.execution.state).toBe('queued');

    await finishRun(open[0]!.id, 'alpha finished');
    open = await fifoRuns();
    expect(open).toHaveLength(1);
    expect(open[0]!.instructions).toContain('fifo-probe beta');
    expect((await fifoQueued()).map((r) => r.instructions).join('\n')).toContain(
      'fifo-probe gamma',
    );

    const heartbeat = await api(
      machineKey,
      'POST',
      `/api/machines/${machine.body.machine.id}/heartbeat`,
      { slots: 1 },
    );
    expect(heartbeat.status).toBe(200);
    expect((heartbeat.body.runs as { id: string }[]).some((r) => r.id === open[0]!.id)).toBe(true);

    await finishRun(open[0]!.id, 'beta finished');
    open = await fifoRuns();
    expect(open).toHaveLength(1);
    expect(open[0]!.instructions).toContain('fifo-probe gamma');
    expect(await fifoQueued()).toHaveLength(0);

    await finishRun(open[0]!.id, 'gamma finished');
    expect(await fifoRuns()).toHaveLength(0);
    expect(await fifoQueued()).toHaveLength(0);

    // Cancelling the active continuous presence also discards mentions that have not started;
    // otherwise cancellation would merely advance the queue and keep executing anyway.
    const cancelMention = async (text: string) => {
      const posted = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
        body: `@Queue Bot ${text}`,
      });
      expect(posted.status).toBe(201);
      await new Promise((r) => setTimeout(r, 150));
    };
    await cancelMention('cancel-probe active.');
    await cancelMention('cancel-probe pending.');
    await new Promise((r) => setTimeout(r, 300));
    const [cancelRun] = (await h.ctx.db.select().from(machineRuns)).filter((r) =>
      r.instructions?.includes('cancel-probe active'),
    );
    expect(cancelRun).toBeTruthy();
    expect(
      (await h.ctx.db.select().from(machineRunQueue)).filter((r) =>
        r.instructions.includes('cancel-probe pending'),
      ),
    ).toHaveLength(1);
    const cancelled = await api(
      alice.token,
      'POST',
      `/api/tasks/${cancelRun!.taskId}/machine-cancel`,
    );
    expect(cancelled.status).toBe(200);
    expect(
      (await h.ctx.db.select().from(machineRunQueue)).filter((r) =>
        r.instructions.includes('cancel-probe'),
      ),
    ).toHaveLength(0);

    await cancelMention('experiment-stop active.');
    await cancelMention('experiment-stop pending.');
    await new Promise((r) => setTimeout(r, 300));
    expect(
      (
        await api(
          member.token,
          'POST',
          `/api/experiments/${experimentId}/executions/${agent.body.agent.id}/cancel`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          alice.token,
          'POST',
          `/api/experiments/${experimentId}/executions/${agent.body.agent.id}/cancel`,
        )
      ).status,
    ).toBe(200);
    expect(
      (await h.ctx.db.select().from(machineRunQueue)).filter((r) =>
        r.instructions.includes('experiment-stop'),
      ),
    ).toHaveLength(0);
  });

  it('carries experiment publication failures into server-captured replies, even after restart', async () => {
    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/experiments`, {
      title: 'Publication visibility',
      summary: 'Prove output publication failure is visible.',
    });
    expect(created.status).toBe(201);
    const experimentId = created.body.experiment.id as string;
    const agent = await api(alice.token, 'POST', `/api/workspaces/${personaWorkspaceId}/agents`, {
      name: 'Publish Witness',
      model: 'default',
      instructions: 'Report concrete output paths.',
    });
    expect(agent.status).toBeLessThan(300);
    const machineKey = (
      await api(alice.token, 'POST', `/api/workspaces/${experimentsWorkspaceId}/api-keys`, {
        name: 'publication-laptop',
        scopes: ['machine'],
      })
    ).body.token as string;
    const machine = await api(
      machineKey,
      'POST',
      `/api/workspaces/${experimentsWorkspaceId}/machines`,
      {
        name: 'publication-laptop',
        platform: 'linux-x64',
        slots: 2,
        agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
        repos: [{ remote: 'github.com/acme/experiments', path: '/home/alice/experiments' }],
      },
    );
    expect(machine.status).toBe(200);

    const mentionText = '@Publish Witness write and run the publication probe.';
    const mention = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: mentionText,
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
    const handed = (heartbeat.body.runs as { id: string; instructions?: string }[]).find((r) =>
      r.instructions?.includes('publication probe'),
    );
    expect(handed).toBeTruthy();
    expect((await api(machineKey, 'POST', `/api/machine-runs/${handed!.id}/claim`)).status).toBe(
      200,
    );
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${handed!.id}/report`, {
          outcome: 'started',
          processId: 'publish-process',
        })
      ).status,
    ).toBe(200);

    const [runRow] = await h.ctx.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.id, handed!.id));
    expect(
      (await api(alice.token, 'POST', `/api/tasks/${runRow!.taskId}/join`, { mode: 'join' }))
        .status,
    ).toBe(200);
    const laneSocket = await connect(h, alice.token);
    await laneSocket.waitFor((m) => m.type === 'welcome');
    laneSocket.send({ type: 'task.subscribe', taskId: runRow!.taskId });
    await laneSocket.waitFor((m) => m.type === 'task.snapshot');
    laneSocket.send({
      type: 'lane.events',
      taskId: runRow!.taskId,
      events: [
        {
          type: 'turn_start',
          turnId: 'publish-turn',
          model: 'default',
          processId: 'publish-process',
        },
        { type: 'text', text: 'I wrote probe.py and results.txt in the experiment directory.' },
        {
          type: 'experiment_publish',
          ok: false,
          branch: 'experiment/publication-visibility-test',
          commit: null,
          error: 'non-fast-forward; rebase conflicts in notes.md',
        },
      ],
    });
    await laneSocket.waitFor((m) => m.type === 'lane.events');
    // Restart-style loss of in-memory lane state: the stored publication event must still make
    // the warning part of the experiment reply when the later turn end closes the machine run.
    await h.ctx.sessions.flushAll();
    (h.ctx.sessions as unknown as { lanes: Map<string, Map<string, unknown>> }).lanes.clear();
    laneSocket.send({
      type: 'lane.events',
      taskId: runRow!.taskId,
      events: [
        { type: 'turn_end', turnId: 'publish-turn', reason: 'done', processId: 'publish-process' },
      ],
    });
    let answer: { body: string; userId: string } | undefined;
    for (let i = 0; i < 20 && !answer; i++) {
      const messages = await api(alice.token, 'GET', `/api/experiments/${experimentId}/messages`);
      answer = (messages.body.messages as { body: string; userId: string }[]).find((m) =>
        m.body.includes('results.txt'),
      );
      if (!answer) await new Promise((r) => setTimeout(r, 100));
    }
    expect(answer).toBeTruthy();
    expect(answer!.userId).toBe(agent.body.agent.id);
    expect(answer!.body).toContain('Kovan could not publish the experiment files');
    expect(answer!.body).toContain('non-fast-forward; rebase conflicts in notes.md');
    const [closed] = await h.ctx.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.id, handed!.id));
    expect(closed).toMatchObject({ status: 'succeeded', endReason: 'replied' });
    const home = await api(alice.token, 'GET', `/api/experiments/${experimentId}/home`);
    const publicationStatus = home.body.execution.agents.find(
      (x: { agentName: string }) => x.agentName === 'Publish Witness',
    );
    expect(publicationStatus).toMatchObject({
      state: 'idle',
      lastRunStatus: 'succeeded',
      publication: {
        state: 'failed',
        error: 'non-fast-forward; rebase conflicts in notes.md',
      },
    });
    laneSocket.close();
  });

  it('does not delete the experiments workspace out from under experiment history', async () => {
    expect(
      (await api(alice.token, 'DELETE', `/api/workspaces/${experimentsWorkspaceId}`)).status,
    ).toBe(409);
  });

  it('lets an owner discover and answer a foreign-agent request without experiment access', async () => {
    const experiments = await api(alice.token, 'GET', `/api/orgs/${alice.orgId}/experiments`);
    const experimentId = experiments.body.experiments.find(
      (x: { title: string }) => x.title === 'Detecting selection',
    ).id as string;
    const agent = await api(
      agentOwner.token,
      'POST',
      `/api/workspaces/${personaWorkspaceId}/agents`,
      {
        name: 'Outside Lens',
        model: 'default',
        instructions: 'Look for missing evidence.',
      },
    );
    expect(agent.status).toBeLessThan(300);
    expect((await api(agentOwner.token, 'GET', `/api/experiments/${experimentId}`)).status).toBe(
      404,
    );

    const mention = await api(alice.token, 'POST', `/api/experiments/${experimentId}/messages`, {
      body: '@Outside Lens please challenge the interpretation of this experiment.',
    });
    expect(mention.status).toBe(201);
    await new Promise((r) => setTimeout(r, 400));

    expect(
      (await api(agentOwner.token, 'GET', `/api/experiments/${experimentId}/agent-requests`))
        .status,
    ).toBe(404);
    const inbox = await api(agentOwner.token, 'GET', '/api/me/experiment-agent-requests');
    expect(inbox.status).toBe(200);
    const pending = inbox.body.requests.find(
      (r: { experimentId: string; status: string }) =>
        r.experimentId === experimentId && r.status === 'pending',
    );
    expect(pending).toMatchObject({
      orgId: alice.orgId,
      experimentTitle: 'Detecting selection',
      agentName: 'Outside Lens',
      requesterName: 'Alice',
      mine: true,
    });
    expect(pending.mentionText).toContain('challenge the interpretation');

    await h.ctx.db.insert(machines).values({
      orgId: alice.orgId,
      userId: agentOwner.id,
      ownerId: agentOwner.id,
      name: 'agent-owner-laptop',
      platform: 'linux-x64',
      slots: 1,
      agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
      repos: [{ remote: 'github.com/acme/experiments', path: '/home/agentowner/experiments' }],
    });
    const answered = await api(
      agentOwner.token,
      'POST',
      `/api/experiment-agent-requests/${pending.id}/answer`,
      { approve: true },
    );
    expect(answered.status).toBe(200);
    await new Promise((r) => setTimeout(r, 500));
    const lent = await api(agentOwner.token, 'GET', '/api/me/experiment-agent-executions');
    expect(lent.status).toBe(200);
    const active = lent.body.executions.find(
      (x: { experimentId: string; agentName: string }) =>
        x.experimentId === experimentId && x.agentName === 'Outside Lens',
    );
    expect(active).toMatchObject({ machineName: 'agent-owner-laptop', state: 'queued' });
    expect(
      (
        await api(
          agentOwner.token,
          'POST',
          `/api/experiments/${experimentId}/executions/${agent.body.agent.id}/cancel`,
        )
      ).status,
    ).toBe(200);
    const lentAfter = await api(agentOwner.token, 'GET', '/api/me/experiment-agent-executions');
    expect(
      lentAfter.body.executions.some(
        (x: { experimentId: string; agentName: string }) =>
          x.experimentId === experimentId && x.agentName === 'Outside Lens',
      ),
    ).toBe(false);
    const after = await api(agentOwner.token, 'GET', '/api/me/experiment-agent-requests');
    expect(
      after.body.requests.some((r: { id: string; status: string }) => r.id === pending.id),
    ).toBe(false);
  });
});
