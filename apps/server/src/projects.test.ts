import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  machineRuns,
  machineRunQueue,
  orgMembers,
  taskDependencies,
  projectInvites,
  tasks as sessionRows,
  workspaceMembers,
} from './db/schema.js';
import { auth, connect, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: { token: string; id: string; orgId: string };
let outsider: { token: string; id: string };
let fullMember: { token: string; id: string };
let collaborator: { token: string; id: string };
let workspaceId: string;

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

async function login(code: string, providerUserId: string, email?: string) {
  return oauthLogin(h, 'github', code, {
    providerUserId,
    login: code,
    name: code[0]!.toUpperCase() + code.slice(1),
    ...(email ? { email } : {}),
    emailVerified: Boolean(email),
  });
}

async function createProject(token: string, name: string) {
  return api(token, 'POST', `/api/workspaces/${workspaceId}/projects`, { name, summary: '' });
}

beforeAll(async () => {
  h = await startHarness();
  const a = await login('alice', '1', 'alice@example.com');
  alice = { token: a.token, id: a.user.id, orgId: '' };
  alice.orgId = (await api(alice.token, 'GET', '/api/me')).body.orgs[0].id;
  const o = await login('outsider', '2', 'outsider@example.com');
  outsider = { token: o.token, id: o.user.id };
  const m = await login('member', '3', 'member@example.com');
  fullMember = { token: m.token, id: m.user.id };
  const c = await login('collaborator', '4', 'collaborator@example.com');
  collaborator = { token: c.token, id: c.user.id };

  const workspace = await api(alice.token, 'POST', '/api/workspaces', {
    orgId: alice.orgId,
    name: 'lab',
    repoUrl: 'github.com/acme/lab',
  });
  expect(workspace.status).toBe(201);
  workspaceId = workspace.body.workspace.id;

  // Full organization membership is the access rule; no legacy workspace membership is needed.
  await h.ctx.db
    .insert(orgMembers)
    .values({ orgId: alice.orgId, userId: fullMember.id, role: 'member' });
});

afterAll(async () => {
  await h.close();
});

describe('project visibility and creation', () => {
  it('lets full organization members create and see projects without workspace membership rows', async () => {
    const created = await createProject(fullMember.token, 'Protein redesign');
    expect(created.status).toBe(201);
    expect(created.body.project).toMatchObject({
      name: 'Protein redesign',
      access: 'owner',
      canManage: true,
    });

    const list = await api(fullMember.token, 'GET', `/api/workspaces/${workspaceId}/projects`);
    expect(list.status).toBe(200);
    // Two: the created one and the workspace's default project, which is real visible work.
    expect(list.body.projects).toHaveLength(2);

    const asAlice = await api(alice.token, 'GET', `/api/projects/${created.body.project.id}`);
    expect(asAlice.status).toBe(200);
    expect(asAlice.body.project).toMatchObject({ access: 'organization', canManage: true });
  });

  it('hides projects and blocks creation for people outside the organization', async () => {
    expect((await createProject(outsider.token, 'Sneaky')).status).toBe(404);
    const list = await api(outsider.token, 'GET', `/api/workspaces/${workspaceId}/projects`);
    expect(list.status).toBe(404);
  });

  it('blocks collaborators from creating workspaces and projects', async () => {
    await h.ctx.db
      .insert(orgMembers)
      .values({ orgId: alice.orgId, userId: collaborator.id, role: 'collaborator' })
      .onConflictDoNothing();
    expect((await createProject(collaborator.token, 'Not allowed')).status).toBe(403);
    const workspace = await api(collaborator.token, 'POST', '/api/workspaces', {
      orgId: alice.orgId,
      name: 'not allowed',
      repoUrl: null,
    });
    expect(workspace.status).toBe(403);
    await h.ctx.db
      .delete(orgMembers)
      .where(and(eq(orgMembers.orgId, alice.orgId), eq(orgMembers.userId, collaborator.id)));
  });
});

describe('project collaborator invitations', () => {
  let projectId: string;
  let token: string;

  beforeAll(async () => {
    const created = await createProject(fullMember.token, 'Cryo-EM analysis');
    projectId = created.body.project.id;
  });

  it('creates an expiring invitation and exposes only project-scoped lookup metadata', async () => {
    const res = await api(fullMember.token, 'POST', `/api/projects/${projectId}/invites`, {
      email: 'collaborator@example.com',
      expiresInDays: 7,
    });
    expect(res.status).toBe(201);
    expect(res.body.invite.email).toBe('collaborator@example.com');
    expect(res.body.invite.link).toContain('/join/?kind=project&t=');
    token = new URL(res.body.invite.link).searchParams.get('t')!;

    const lookup = await h.app.inject({
      method: 'GET',
      url: `/api/project-invites/lookup?t=${token}`,
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json()).toMatchObject({
      status: 'pending',
      projectName: 'Cryo-EM analysis',
      workspaceName: 'lab',
      inviterName: 'Member',
      sentTo: 'collaborator@example.com',
    });
    expect(lookup.json()).not.toHaveProperty('members');
    expect(lookup.json()).not.toHaveProperty('workspaceId');
  });

  it('acceptance creates project participation and collaborator membership, not full membership', async () => {
    const before = await api(collaborator.token, 'GET', `/api/projects/${projectId}`);
    expect(before.status).toBe(404);

    const accepted = await api(collaborator.token, 'POST', '/api/project-invites/accept', {
      token,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ projectId, workspaceId });

    const me = await api(collaborator.token, 'GET', '/api/me');
    const membership = me.body.orgs.find((o: { id: string }) => o.id === alice.orgId);
    expect(membership.role).toBe('collaborator');

    const project = await api(collaborator.token, 'GET', `/api/projects/${projectId}`);
    expect(project.status).toBe(200);
    expect(project.body.project).toMatchObject({ access: 'participant', canManage: false });

    const list = await api(collaborator.token, 'GET', `/api/workspaces/${workspaceId}/projects`);
    expect(list.body.projects.map((p: { id: string }) => p.id)).toEqual([projectId]);
    const orgList = await api(collaborator.token, 'GET', `/api/orgs/${alice.orgId}/projects`);
    expect(orgList.status).toBe(200);
    expect(orgList.body.projects.map((p: { id: string }) => p.id)).toEqual([projectId]);
    const fullOrgList = await api(fullMember.token, 'GET', `/api/orgs/${alice.orgId}/projects`);
    expect(fullOrgList.body.projects.length).toBeGreaterThan(1);

    const again = await api(collaborator.token, 'POST', '/api/project-invites/accept', { token });
    expect(again.status).toBe(200);
  });

  it('lets project collaborators create, list, see, and watch only project-linked sessions', async () => {
    const created = await api(collaborator.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      projectId,
      title: 'Project session',
      branch: 'kovan/project-session',
    });
    expect(created.status).toBe(200);
    expect(created.body.task.projectId).toBe(projectId);

    const listed = await api(collaborator.token, 'GET', `/api/workspaces/${workspaceId}/tasks`);
    expect(listed.status).toBe(200);
    expect(listed.body.tasks.map((s: { id: string }) => s.id)).toEqual([created.body.task.id]);
    expect(
      (await api(collaborator.token, 'GET', `/api/tasks/${created.body.task.id}`)).status,
    ).toBe(200);
    expect(
      (
        await api(collaborator.token, 'POST', `/api/tasks/${created.body.task.id}/join`, {
          mode: 'watch',
        })
      ).status,
    ).toBe(200);
    expect((await api(outsider.token, 'GET', `/api/tasks/${created.body.task.id}`)).status).toBe(
      404,
    );

    // Legacy workspace access alone does not open a project-linked session any more.
    const legacyUser = await login('legacy-editor', '6', 'legacy-editor@example.com');
    await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/invites`, {
      githubLogin: 'legacy-editor',
      role: 'editor',
    });
    for (const [method, url] of [
      ['GET', `/api/tasks/${created.body.task.id}`],
      ['GET', `/api/tasks/${created.body.task.id}/transcript`],
      ['GET', `/api/tasks/${created.body.task.id}/diff`],
      ['POST', `/api/tasks/${created.body.task.id}/end`],
    ] as const)
      expect((await api(legacyUser.token, method, url, {})).status, `${method} ${url}`).toBe(404);

    expect(
      (
        await api(collaborator.token, 'POST', `/api/tasks/${created.body.task.id}/join`, {
          mode: 'join',
        })
      ).status,
    ).toBe(200);
    expect(
      (await api(collaborator.token, 'GET', `/api/tasks/${created.body.task.id}/transcript`))
        .status,
    ).toBe(200);
    expect(
      (await api(collaborator.token, 'GET', `/api/tasks/${created.body.task.id}/diff`)).status,
    ).toBe(200);
    const legacy = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Legacy workspace session',
      branch: 'kovan/legacy-workspace-session',
    });
    expect(legacy.status).toBe(200);
    const afterLegacy = await api(
      collaborator.token,
      'GET',
      `/api/workspaces/${workspaceId}/tasks`,
    );
    expect(afterLegacy.body.tasks.map((s: { id: string }) => s.id)).toEqual([created.body.task.id]);

    expect(
      (await api(collaborator.token, 'POST', `/api/tasks/${created.body.task.id}/end`, {})).status,
    ).toBe(200);
  });

  it('creates draft task proposals in a batch without starting execution', async () => {
    expect(
      (
        await api(outsider.token, 'POST', `/api/projects/${projectId}/task-drafts`, {
          tasks: [{ title: 'Hidden work', after: [] }],
        })
      ).status,
    ).toBe(404);

    expect(
      (
        await api(collaborator.token, 'POST', `/api/projects/${projectId}/task-drafts`, {
          tasks: [
            { title: 'First', after: [1] },
            { title: 'Second', after: [0] },
          ],
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await api(collaborator.token, 'POST', `/api/projects/${projectId}/task-drafts`, {
          tasks: [{ title: 'Ordering left implicit' }],
        })
      ).status,
    ).toBe(400);

    const invalidOwner = await api(
      collaborator.token,
      'POST',
      `/api/projects/${projectId}/task-drafts`,
      {
        tasks: [{ title: 'Hidden ownership', after: [], ownerId: outsider.id }],
      },
    );
    expect(invalidOwner.status).toBe(400);
    expect(invalidOwner.body.error.message).toContain('can pick up work');

    const created = await api(
      collaborator.token,
      'POST',
      `/api/projects/${projectId}/task-drafts`,
      {
        tasks: [
          {
            title: 'Map the data model',
            detail: 'Name the tables and their ownership boundaries.',
            after: [],
            ownerId: collaborator.id,
          },
          {
            title: 'Sketch the import path',
            detail:
              'Use the mapped model; leave destructive migration outside the scope.\nOPENAI_API_KEY=abcdef123456',
            after: [0],
            ownerId: alice.id,
          },
        ],
      },
    );
    expect(created.status).toBe(201);
    expect(created.body.tasks).toHaveLength(2);
    expect(created.body.tasks.map((s: { title: string }) => s.title)).toEqual([
      'Map the data model',
      'Sketch the import path',
    ]);
    expect(created.body.tasks[0].detail).toBe('Name the tables and their ownership boundaries.');
    expect(created.body.tasks[0].dependsOn).toEqual([]);
    expect(created.body.tasks[0].owner).toMatchObject({
      id: collaborator.id,
      name: 'Collaborator',
    });
    expect(created.body.tasks[1].owner).toMatchObject({ id: alice.id, name: 'Alice' });
    expect(created.body.tasks[1].detail).toContain('destructive migration');
    expect(created.body.tasks[1].detail).toContain('OPENAI_API_KEY=[redacted]');
    expect(created.body.tasks[1].detail).not.toContain('abcdef123456');
    expect(created.body.tasks[1].dependsOn).toEqual([created.body.tasks[0].id]);
    for (const task of created.body.tasks) {
      expect(task).toMatchObject({
        projectId,
        kind: 'task',
        taskState: 'draft',
        status: 'active',
        machine: null,
        machineRun: null,
      });
      expect(task.participants).toEqual([]);
    }
    const storedDependencies = await h.ctx.db
      .select()
      .from(taskDependencies)
      .where(eq(taskDependencies.taskId, created.body.tasks[1].id));
    expect(storedDependencies).toHaveLength(1);
    const runs = await h.ctx.db
      .select({ id: machineRuns.id })
      .from(machineRuns)
      .where(
        inArray(
          machineRuns.taskId,
          created.body.tasks.map((s: { id: string }) => s.id),
        ),
      );
    expect(runs).toEqual([]);

    const dependent = created.body.tasks[1];
    const blocked = await api(collaborator.token, 'POST', `/api/tasks/${dependent.id}/join`, {
      mode: 'join',
      harness: 'kovan',
      model: 'm',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('dependencies_unfinished');
    expect(blocked.body.error.message).toContain('Map the data model');
    expect(
      (
        await api(collaborator.token, 'POST', `/api/tasks/${dependent.id}/join`, {
          mode: 'watch',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          collaborator.token,
          'PATCH',
          `/api/tasks/${created.body.tasks[0].id}/task-state`,
          { state: 'archived' },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(collaborator.token, 'POST', `/api/tasks/${dependent.id}/join`, {
          mode: 'join',
          harness: 'kovan',
          model: 'm',
        })
      ).status,
    ).toBe(200);
  });

  it('lets a person explicitly override dependency ordering when picking up a task', async () => {
    const created = await api(
      collaborator.token,
      'POST',
      `/api/projects/${projectId}/task-drafts`,
      {
        tasks: [
          { title: 'Override foundation', after: [] },
          { title: 'Override follower', after: [0] },
        ],
      },
    );
    expect(created.status).toBe(201);
    const dependent = created.body.tasks[1];

    const blocked = await api(collaborator.token, 'POST', `/api/tasks/${dependent.id}/join`, {
      mode: 'join',
      harness: 'kovan',
      model: 'm',
      overrideDependencies: false,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('dependencies_unfinished');

    const joined = await api(collaborator.token, 'POST', `/api/tasks/${dependent.id}/join`, {
      mode: 'join',
      harness: 'kovan',
      model: 'm',
      overrideDependencies: true,
    });
    expect(joined.status).toBe(200);
    expect(joined.body.task.participants).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: collaborator.id, mode: 'join' })]),
    );
    expect(
      (
        await api(collaborator.token, 'GET', `/api/tasks/${dependent.id}/activity`)
      ).body.activity.some(
        (entry: { kind: string; text: string; detail: string | null }) =>
          entry.kind === 'task_dependency_overridden' &&
          entry.text === 'Collaborator started the task before its dependencies finished' &&
          entry.detail === '“Override foundation”',
      ),
    ).toBe(true);
  });

  it('serves the project home to project people only: detail, participants, sessions, activity', async () => {
    const first = await api(collaborator.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      projectId,
      title: 'Home session one',
      branch: 'kovan/home-one',
    });
    const second = await api(fullMember.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      projectId,
      title: 'Home session two',
      branch: 'kovan/home-two',
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // Something happening in a project session is project activity.
    await api(collaborator.token, 'POST', `/api/tasks/${first.body.task.id}/join`, {
      mode: 'watch',
    });

    const home = await api(collaborator.token, 'GET', `/api/projects/${projectId}/home`);
    expect(home.status).toBe(200);
    expect(home.body.project).toMatchObject({ id: projectId, name: 'Cryo-EM analysis' });
    expect(home.body.participants.length).toBeGreaterThan(0);
    const homeTasks = home.body.tasks as { id: string; projectId: string }[];
    expect(homeTasks.map((x) => x.id)).toEqual(
      expect.arrayContaining([first.body.task.id, second.body.task.id]),
    );
    expect(homeTasks.every((x) => x.projectId === projectId)).toBe(true);
    // Unlinked workspace sessions never appear in the project home.
    const legacy = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Unlinked home-test session',
      branch: 'kovan/unlinked-home',
    });
    expect(legacy.status).toBe(200);
    expect(homeTasks.map((x) => x.id)).not.toContain(legacy.body.task.id);
    const kinds = (home.body.activity as { taskId: string; kind: string }[]).filter(
      (a) => a.taskId === first.body.task.id,
    );
    expect(kinds.length).toBeGreaterThan(0);

    // Full members read the same home; outsiders and legacy-only members do not.
    expect((await api(fullMember.token, 'GET', `/api/projects/${projectId}/home`)).status).toBe(
      200,
    );
    expect((await api(outsider.token, 'GET', `/api/projects/${projectId}/home`)).status).toBe(404);
    const legacyOnly = await login('legacy-only', '8', 'legacy-only@example.com');
    await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/invites`, {
      githubLogin: 'legacy-only',
      role: 'editor',
    });
    expect((await api(legacyOnly.token, 'GET', `/api/projects/${projectId}/home`)).status).toBe(
      404,
    );
  });

  it('runs the project conversation: project people read and post, others cannot', async () => {
    expect(
      (await api(collaborator.token, 'GET', `/api/projects/${projectId}/messages`)).status,
    ).toBe(200);
    const posted = await api(collaborator.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: 'Should the first milestone be ingestion or the alignment dashboard?',
    });
    expect(posted.status).toBe(201);
    expect(posted.body.message).toMatchObject({
      projectId,
      userId: collaborator.id,
      body: 'Should the first milestone be ingestion or the alignment dashboard?',
    });
    const reply = await api(fullMember.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: 'Ingestion first: the dashboard is meaningless without data.',
    });
    expect(reply.status).toBe(201);

    const list = await api(fullMember.token, 'GET', `/api/projects/${projectId}/messages`);
    expect(list.status).toBe(200);
    const bodies = (list.body.messages as { body: string; name: string }[]).map((m) => m.body);
    expect(bodies).toEqual([
      'Should the first milestone be ingestion or the alignment dashboard?',
      'Ingestion first: the dashboard is meaningless without data.',
    ]);
    expect((list.body.messages as { name: string }[])[0]!.name).toBe('Collaborator');

    // Empty messages are rejected; outsiders cannot read or post at all.
    expect(
      (await api(collaborator.token, 'POST', `/api/projects/${projectId}/messages`, { body: '  ' }))
        .status,
    ).toBe(400);
    expect((await api(outsider.token, 'GET', `/api/projects/${projectId}/messages`)).status).toBe(
      404,
    );
    expect(
      (await api(outsider.token, 'POST', `/api/projects/${projectId}/messages`, { body: 'hello' }))
        .status,
    ).toBe(404);
  });

  it('fans project conversation messages out per workspace subscriber access', async () => {
    const legacyUser = await login('conv-legacy', '9', 'conv-legacy@example.com');
    await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/invites`, {
      githubLogin: 'conv-legacy',
      role: 'editor',
    });

    const legacyWatcher = await connect(h, legacyUser.token);
    await legacyWatcher.waitFor((m) => m.type === 'welcome');
    legacyWatcher.send({ type: 'subscribe', workspaceId });
    const legacySub = await legacyWatcher.waitFor<{ type: string; epoch: string; seq: number }>(
      (m) => m.type === 'subscribed',
    );

    const fullWatcher = await connect(h, fullMember.token);
    await fullWatcher.waitFor((m) => m.type === 'welcome');
    fullWatcher.send({ type: 'subscribe', workspaceId });
    const fullSub = await fullWatcher.waitFor<{ type: string; epoch: string; seq: number }>(
      (m) => m.type === 'subscribed',
    );

    const collabWatcher = await connect(h, collaborator.token);
    await collabWatcher.waitFor((m) => m.type === 'welcome');
    collabWatcher.send({ type: 'subscribe', workspaceId });
    const collaboratorSub = await collabWatcher.waitFor<{
      type: string;
      epoch: string;
      seq: number;
    }>((m) => m.type === 'subscribed');

    legacyWatcher.messages.length = 0;
    fullWatcher.messages.length = 0;
    collabWatcher.messages.length = 0;

    const posted = await api(collaborator.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: 'Realtime check: does everyone who should see this see it?',
    });
    expect(posted.status).toBe(201);

    // Collaborator and full member receive it through their workspace subscriptions…
    const collabGot = await collabWatcher.waitFor<{ type: string }>(
      (m) => m.type === 'project.message',
    );
    expect(collabGot.type).toBe('project.message');
    const fullGot = await fullWatcher.waitFor<{ type: string }>(
      (m) => m.type === 'project.message',
    );
    expect(fullGot.type).toBe('project.message');

    // …the legacy-only member never does.
    await new Promise((r) => setTimeout(r, 300));
    expect(
      legacyWatcher.messages.some((m) => (m as { type: string }).type === 'project.message'),
    ).toBe(false);

    // Reconnect catch-up applies the same filtering: full member replays it, legacy does not.
    for (const [token, since, expectMessage] of [
      [legacyUser.token, legacySub, false],
      [fullMember.token, fullSub, true],
      [collaborator.token, collaboratorSub, true],
    ] as const) {
      const replay = await connect(h, token);
      await replay.waitFor((m) => m.type === 'welcome');
      replay.send({ type: 'subscribe', workspaceId, since });
      await replay.waitFor((m) => m.type === 'subscribed');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(
        replay.messages.some((m) => (m as { type: string }).type === 'project.message'),
        `conversation replay for ${token}`,
      ).toBe(expectMessage);
      replay.close();
    }

    legacyWatcher.close();
    fullWatcher.close();
    collabWatcher.close();
  });

  it('versions the project plan document and conflicts stale saves honestly', async () => {
    // No plan yet: revision 0, empty body.
    const empty = await api(collaborator.token, 'GET', `/api/projects/${projectId}/plan`);
    expect(empty.status).toBe(200);
    expect(empty.body.plan).toMatchObject({ projectId, revision: 0, body: '' });

    // The first save builds on revision 0.
    const first = await api(collaborator.token, 'PUT', `/api/projects/${projectId}/plan`, {
      baseRevision: 0,
      body: '# Cryo-EM analysis\n\n## Goal\nReproduce the benchmark pipeline.',
    });
    expect(first.status).toBe(200);
    expect(first.body.plan.revision).toBe(1);

    // A full member reads it and extends it from the current revision.
    const read = await api(fullMember.token, 'GET', `/api/projects/${projectId}/plan`);
    expect(read.body.plan.body).toContain('Reproduce the benchmark pipeline.');
    const second = await api(fullMember.token, 'PUT', `/api/projects/${projectId}/plan`, {
      baseRevision: 1,
      body: '# Cryo-EM analysis\n\n## Goal\nReproduce and improve the benchmark pipeline.',
    });
    expect(second.status).toBe(200);
    expect(second.body.plan.revision).toBe(2);

    // A save based on a stale revision conflicts instead of overwriting.
    const stale = await api(collaborator.token, 'PUT', `/api/projects/${projectId}/plan`, {
      baseRevision: 1,
      body: '# Stale edit',
    });
    expect(stale.status).toBe(409);
    const after = await api(collaborator.token, 'GET', `/api/projects/${projectId}/plan`);
    expect(after.body.plan.revision).toBe(2);
    expect(after.body.plan.body).toContain('improve');

    // The home aggregation carries the plan; outsiders can neither read nor write it.
    const home = await api(collaborator.token, 'GET', `/api/projects/${projectId}/home`);
    expect(home.body.plan.revision).toBe(2);
    expect((await api(outsider.token, 'GET', `/api/projects/${projectId}/plan`)).status).toBe(404);
    expect(
      (
        await api(outsider.token, 'PUT', `/api/projects/${projectId}/plan`, {
          baseRevision: 2,
          body: 'x',
        })
      ).status,
    ).toBe(404);
  });

  it('graduates the project to implementation when every owner approves the plan', async () => {
    // The project starts in planning mode; its creator (the full member) is its owner.
    const home = await api(fullMember.token, 'GET', `/api/projects/${projectId}/home`);
    expect(home.body.project.mode).toBe('planning');
    expect(home.body.graduation.required.map((r: { userId: string }) => r.userId)).toEqual([
      fullMember.id,
    ]);
    expect(home.body.graduation.complete).toBe(false);

    // Participants without the owner role cannot approve; outsiders cannot even read the state.
    const collabApprove = await api(
      collaborator.token,
      'POST',
      `/api/projects/${projectId}/graduation-approval`,
    );
    expect(collabApprove.status).toBe(403);
    expect((await api(outsider.token, 'GET', `/api/projects/${projectId}/graduation`)).status).toBe(
      404,
    );

    // The single owner approves: with unanimity the project graduates immediately.
    // A live planning session exists for the project: graduation must close it.
    const [planningRow] = await h.ctx.db
      .insert(sessionRows)
      .values({
        workspaceId,
        projectId,
        kind: 'planning',
        title: 'Planning — fixture',
        branch: null,
        createdBy: fullMember.id,
      })
      .returning();
    const approved = await api(
      fullMember.token,
      'POST',
      `/api/projects/${projectId}/graduation-approval`,
    );
    expect(approved.status).toBe(200);
    expect(approved.body.graduated).toBe(true);
    expect(approved.body.graduation.complete).toBe(true);
    const after = await api(fullMember.token, 'GET', `/api/projects/${projectId}`);
    expect(after.body.project.mode).toBe('implementation');
    const [closed] = await h.ctx.db
      .select({ status: sessionRows.status })
      .from(sessionRows)
      .where(eq(sessionRows.id, planningRow!.id));
    expect(closed!.status).toBe('ended');

    // Approving again is a no-op; rescinding after graduation is rejected honestly.
    const again = await api(
      fullMember.token,
      'POST',
      `/api/projects/${projectId}/graduation-approval`,
    );
    expect(again.body.graduated).toBe(false);
    expect(
      (await api(fullMember.token, 'DELETE', `/api/projects/${projectId}/graduation-approval`))
        .status,
    ).toBe(409);

    // An owner can return the project to planning; approvals reset for the next round.
    const back = await api(
      fullMember.token,
      'POST',
      `/api/projects/${projectId}/return-to-planning`,
    );
    expect(back.status).toBe(200);
    expect(back.body.project.mode).toBe('planning');
    const reset = await api(fullMember.token, 'GET', `/api/projects/${projectId}/graduation`);
    expect(reset.body.graduation.approved).toEqual([]);
    expect(reset.body.graduation.complete).toBe(false);
  });

  it('dispatches planning work when a message mentions the authors own AI teammate', async () => {
    // Alice owns the workspace legacy-side, so she can create the teammate and the machine.
    const agent = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/agents`, {
      name: 'Skeptic',
      model: 'default',
      instructions: 'You attack weak assumptions in plans.',
    });
    expect(agent.status).toBeLessThan(300);
    const machineKey = (
      await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/api-keys`, {
        name: 'alice-laptop',
        scopes: ['machine'],
      })
    ).body.token as string;
    const machine = await api(machineKey, 'POST', `/api/workspaces/${workspaceId}/machines`, {
      name: 'alice-laptop',
      platform: 'linux-x64',
      slots: 2,
      agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
      repos: [{ remote: 'github.com/acme/lab', path: '/home/alice/lab' }],
    });
    expect(machine.status).toBe(200);

    // Mentioning her own teammate dispatches: planning session plus a machine run carrying context.
    const mention = await api(alice.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: '@Skeptic what is weakest in this plan?',
    });
    expect(mention.status).toBe(201);
    await new Promise((r) => setTimeout(r, 400));

    const home = await api(alice.token, 'GET', `/api/projects/${projectId}/home`);
    const planning = (home.body.tasks as { id: string; kind: string; title: string }[]).find(
      (x) => x.kind === 'planning',
    );
    expect(planning).toBeTruthy();
    expect(planning!.title).toContain('Planning');

    const runs = await api(
      machineKey,
      'POST',
      `/api/machines/${machine.body.machine.id}/heartbeat`,
      { slots: 2 },
    );
    expect(runs.status).toBe(200);
    const handed = (runs.body.runs as { instructions?: string; status: string }[]) ?? [];
    expect(handed.length).toBeGreaterThan(0);
    expect(handed[0]!.instructions).toContain('what is weakest in this plan?');
    expect(handed[0]!.instructions).toContain('attack weak assumptions');

    // A second mention reuses the same continuous planning session rather than spawning another.
    await api(alice.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: '@Skeptic and what about the timeline?',
    });
    await new Promise((r) => setTimeout(r, 400));
    const home2 = await api(alice.token, 'GET', `/api/projects/${projectId}/home`);
    // Active ones: earlier tests graduated this project once, ending that era's sessions.
    const planningTasks = (home2.body.tasks as { kind: string; status?: string }[]).filter(
      (x) => x.kind === 'planning' && x.status !== 'ended',
    );
    expect(planningTasks.length).toBe(1);

    // And the second mention genuinely dispatched — the silent-failure hole this test once
    // had. Because the first execution is still open, it is preserved as queued FIFO work
    // rather than overwriting the active run's instructions.
    const redispatchedRuns = await h.ctx.db
      .select({ instructions: machineRuns.instructions })
      .from(machineRuns);
    const redispatchedQueue = await h.ctx.db
      .select({ instructions: machineRunQueue.instructions })
      .from(machineRunQueue);
    expect(
      [...redispatchedRuns, ...redispatchedQueue].some((r) =>
        r.instructions?.includes('what about the timeline?'),
      ),
    ).toBe(true);

    // Messages without mentions, and mentions of nobody the author owns, dispatch nothing new.
    const before = (
      await api(machineKey, 'POST', `/api/machines/${machine.body.machine.id}/heartbeat`, {
        slots: 2,
      })
    ).body.runs.length;
    await api(alice.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: 'No mention here, just talking.',
    });
    await api(collaborator.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: '@Skeptic are you there? (the collaborator does not own Skeptic)',
    });
    await new Promise((r) => setTimeout(r, 400));
    const after = (
      await api(machineKey, 'POST', `/api/machines/${machine.body.machine.id}/heartbeat`, {
        slots: 2,
      })
    ).body.runs.length;
    expect(after).toBe(before);

    // The machine does the work: claim, start, and post the agent's reply back. The reply
    // joins the project conversation authored by the agent persona, and the run closes.
    const handed2 = (
      await api(machineKey, 'POST', `/api/machines/${machine.body.machine.id}/heartbeat`, {
        slots: 2,
      })
    ).body.runs as { id: string; status: string }[];
    const open = handed2.find((r) => r.status === 'queued' || r.status === 'claimed');
    expect(open).toBeTruthy();
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${open!.id}/reply`, {
          text: 'This reply is too early.',
        })
      ).status,
    ).toBe(409);
    expect((await api(machineKey, 'POST', `/api/machine-runs/${open!.id}/claim`)).status).toBe(200);
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${open!.id}/report`, {
          outcome: 'started',
        })
      ).status,
    ).toBe(200);
    const replied = await api(machineKey, 'POST', `/api/machine-runs/${open!.id}/reply`, {
      text: 'The plan is weakest on rollback: it never says how a bad migration is undone.',
    });
    expect(replied.status).toBe(201);
    expect(replied.body.run.status).toBe('succeeded');

    const stream = await api(alice.token, 'GET', `/api/projects/${projectId}/messages`);
    const bodies = stream.body.messages as { body: string; authorName?: string; userId: string }[];
    const answer = bodies.find((m) => m.body.includes('rollback'));
    expect(answer).toBeTruthy();

    // A duplicate delivery is a no-op: the run is closed, no second message appears.
    const countBefore = bodies.length;
    const dupe = await api(machineKey, 'POST', `/api/machine-runs/${open!.id}/reply`, {
      text: 'duplicate delivery',
    });
    expect(dupe.status).toBeLessThan(300);
    const stream2 = await api(alice.token, 'GET', `/api/projects/${projectId}/messages`);
    expect((stream2.body.messages as unknown[]).length).toBe(countBefore);

    // The timeline mention was queued behind that first execution. Finish it now so the
    // following reply-path exercises start with an empty FIFO rather than accidentally
    // executing the wrong mention.
    const timelineRun = (await h.ctx.db.select().from(machineRuns)).find(
      (r) =>
        r.instructions?.includes('what about the timeline?') &&
        ['queued', 'claimed', 'running'].includes(r.status),
    );
    expect(timelineRun).toBeTruthy();
    expect(
      (await api(machineKey, 'POST', `/api/machine-runs/${timelineRun!.id}/claim`)).status,
    ).toBe(200);
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${timelineRun!.id}/report`, {
          outcome: 'started',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${timelineRun!.id}/reply`, {
          text: 'The timeline needs an explicit rollback rehearsal.',
        })
      ).status,
    ).toBe(201);

    // Server-side capture is the durable path: once the machine reports the run started,
    // the lane's own turn events close it and post the reply even if the connector process
    // never makes the explicit reply call (for example because the desktop restarted).
    await api(alice.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: '@Skeptic please answer through the lane events.',
    });
    await new Promise((r) => setTimeout(r, 400));
    const captureHandoff = (
      await api(machineKey, 'POST', `/api/machines/${machine.body.machine.id}/heartbeat`, {
        slots: 2,
      })
    ).body.runs as { id: string; status: string }[];
    const captureRun = captureHandoff.find((r) => r.status === 'queued' || r.status === 'claimed');
    expect(captureRun).toBeTruthy();
    expect(
      (await api(machineKey, 'POST', `/api/machine-runs/${captureRun!.id}/claim`)).status,
    ).toBe(200);
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${captureRun!.id}/report`, {
          outcome: 'started',
        })
      ).status,
    ).toBe(200);
    expect(
      (await api(alice.token, 'POST', `/api/tasks/${planning!.id}/join`, { mode: 'join' })).status,
    ).toBe(200);
    const laneSocket = await connect(h, alice.token);
    await laneSocket.waitFor((m) => m.type === 'welcome');
    laneSocket.send({ type: 'task.subscribe', taskId: planning!.id });
    await laneSocket.waitFor((m) => m.type === 'task.snapshot');
    laneSocket.send({
      type: 'lane.events',
      taskId: planning!.id,
      events: [
        { type: 'turn_start', turnId: 'capture-turn', model: 'default' },
        { type: 'text', text: 'The lane itself carried this answer back.' },
      ],
    });
    await laneSocket.waitFor((m) => m.type === 'lane.events');
    // Even a server restart does not lose the answer: already-flushed transcript chunks are
    // the fallback when the lane's in-memory accumulation is gone.
    await h.ctx.sessions.flushAll();
    (h.ctx.sessions as unknown as { lanes: Map<string, Map<string, unknown>> }).lanes.clear();
    laneSocket.send({
      type: 'lane.events',
      taskId: planning!.id,
      events: [{ type: 'turn_end', turnId: 'capture-turn', reason: 'done' }],
    });
    let captured: { body: string; userId: string } | undefined;
    for (let i = 0; i < 20 && !captured; i++) {
      const messages = await api(alice.token, 'GET', `/api/projects/${projectId}/messages`);
      captured = (messages.body.messages as { body: string; userId: string }[]).find((m) =>
        m.body.includes('lane itself carried this answer'),
      );
      if (!captured) await new Promise((r) => setTimeout(r, 100));
    }
    expect(captured).toBeTruthy();
    const [closedCapture] = await h.ctx.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.id, captureRun!.id));
    expect(closedCapture).toMatchObject({ status: 'succeeded', endReason: 'replied' });
    // The connector's older explicit fallback now loses the race atomically: no duplicate post.
    const fallback = await api(machineKey, 'POST', `/api/machine-runs/${captureRun!.id}/reply`, {
      text: 'duplicate fallback',
    });
    expect(fallback.status).toBeLessThan(300);
    expect(fallback.body.message).toBeNull();
    laneSocket.close();

    // A run that cannot start answers visibly instead of leaving the mention silent, and a
    // duplicate failure report does not post that failure twice.
    await api(alice.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: '@Skeptic this one cannot start.',
    });
    await new Promise((r) => setTimeout(r, 400));
    const failedHandoff = (
      await api(machineKey, 'POST', `/api/machines/${machine.body.machine.id}/heartbeat`, {
        slots: 2,
      })
    ).body.runs as { id: string; status: string }[];
    const failedRun = failedHandoff.find((r) => r.status === 'queued' || r.status === 'claimed');
    expect(failedRun).toBeTruthy();
    expect((await api(machineKey, 'POST', `/api/machine-runs/${failedRun!.id}/claim`)).status).toBe(
      200,
    );
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${failedRun!.id}/report`, {
          outcome: 'failed',
          error: 'the harness binary is missing',
        })
      ).status,
    ).toBe(200);
    let failureNotice: { body: string } | undefined;
    for (let i = 0; i < 20 && !failureNotice; i++) {
      const messages = await api(alice.token, 'GET', `/api/projects/${projectId}/messages`);
      failureNotice = (messages.body.messages as { body: string }[]).find((m) =>
        m.body.includes('could not start this planning run'),
      );
      if (!failureNotice) await new Promise((r) => setTimeout(r, 100));
    }
    expect(failureNotice?.body).toContain('the harness binary is missing');
    const failuresBefore = (
      await api(alice.token, 'GET', `/api/projects/${projectId}/messages`)
    ).body.messages.filter((m: { body: string }) =>
      m.body.includes('could not start this planning run'),
    ).length;
    await api(machineKey, 'POST', `/api/machine-runs/${failedRun!.id}/report`, {
      outcome: 'failed',
      error: 'the harness binary is missing',
    });
    const failuresAfter = (
      await api(alice.token, 'GET', `/api/projects/${projectId}/messages`)
    ).body.messages.filter((m: { body: string }) =>
      m.body.includes('could not start this planning run'),
    ).length;
    expect(failuresAfter).toBe(failuresBefore);

    // The agent's reply never retriggered dispatch: no new runs appeared for it.
    const final = (
      await api(machineKey, 'POST', `/api/machines/${machine.body.machine.id}/heartbeat`, {
        slots: 2,
      })
    ).body.runs as { id: string; status: string }[];
    expect(final.filter((r) => r.status === 'queued')).toHaveLength(0);
  });

  it('mentioning someone elses teammate creates a request the owner approves to dispatch', async () => {
    // Alice owns Skeptic and her machine from the dispatch test's arrangement.
    const agent = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/agents`, {
      name: 'Oracle',
      model: 'default',
      instructions: 'You answer with care for second-order effects.',
    });
    expect(agent.status).toBeLessThan(300);
    const machineKey = (
      await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/api-keys`, {
        name: 'alice-req-laptop',
        scopes: ['machine'],
      })
    ).body.token as string;
    const machine = await api(machineKey, 'POST', `/api/workspaces/${workspaceId}/machines`, {
      name: 'alice-req-laptop',
      platform: 'linux-x64',
      slots: 2,
      agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
      repos: [{ remote: 'github.com/acme/lab', path: '/home/alice/lab' }],
    });
    expect(machine.status).toBe(200);

    // A full member mentions alice's teammate: nothing executes, a request appears instead.
    await api(fullMember.token, 'POST', `/api/projects/${projectId}/messages`, {
      body: '@Oracle what do you make of the rollout order?',
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(
      (
        (
          await api(machineKey, 'POST', `/api/machines/${machine.body.machine.id}/heartbeat`, {
            slots: 2,
          })
        ).body.runs as unknown[]
      ).filter((r) => (r as { status: string }).status === 'queued'),
    ).toHaveLength(0);

    const forOwner = await api(alice.token, 'GET', `/api/projects/${projectId}/agent-requests`);
    const pending = (
      forOwner.body.requests as {
        id: string;
        mine: boolean;
        agentName: string;
        requesterName: string;
        status: string;
      }[]
    ).find((r) => r.agentName === 'Oracle' && r.status === 'pending');
    expect(pending).toBeTruthy();
    expect(pending!.mine).toBe(true);
    const forAsker = await api(
      fullMember.token,
      'GET',
      `/api/projects/${projectId}/agent-requests`,
    );
    const theirs = (forAsker.body.requests as { id: string; mine: boolean }[]).find(
      (r) => r.id === pending!.id,
    );
    expect(theirs).toBeTruthy();
    expect(theirs!.mine).toBe(false);

    // The requester cannot answer it (404 — not theirs); the owner can. Approval dispatches on the owner's machine.
    expect(
      (
        await api(fullMember.token, 'POST', `/api/agent-requests/${pending!.id}/answer`, {
          approve: true,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(alice.token, 'POST', `/api/agent-requests/${pending!.id}/answer`, {
          approve: true,
        })
      ).status,
    ).toBeLessThan(300);
    // Verify through the database: machine-key heartbeat semantics are per-machine, and
    // 'auto' may pick either of alice's machines — what matters is that the run exists.
    const dbRuns = await h.ctx.db
      .select({ instructions: machineRuns.instructions })
      .from(machineRuns);
    expect(
      dbRuns.some((r) => r.instructions?.includes('what do you make of the rollout order?')),
    ).toBe(true);
    expect(dbRuns.some((r) => r.instructions?.includes('second-order effects'))).toBe(true);

    // Answered once: a second answer conflicts honestly.
    expect(
      (
        await api(alice.token, 'POST', `/api/agent-requests/${pending!.id}/answer`, {
          approve: true,
        })
      ).status,
    ).toBe(409);
  });

  it('centralizes project authorization across session collaboration surfaces', async () => {
    const legacyUser = await login('project-surface-legacy', '7', 'surface-legacy@example.com');
    await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/invites`, {
      githubLogin: 'project-surface-legacy',
      role: 'editor',
    });
    const created = await api(collaborator.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      projectId,
      title: 'Project collaboration surface',
      branch: 'kovan/project-collaboration-surface',
    });
    expect(created.status).toBe(200);
    const taskId = created.body.task.id as string;

    // Legacy workspace membership alone opens none of the project-linked session surfaces.
    for (const [method, url, payload] of [
      ['GET', `/api/tasks/${taskId}/plan`, {}],
      ['POST', `/api/tasks/${taskId}/plan/steps`, { steps: [{ title: 'Forbidden' }] }],
      ['GET', `/api/workspaces/${workspaceId}/comments?taskId=${taskId}`, {}],
      [
        'POST',
        `/api/workspaces/${workspaceId}/comments`,
        { taskId, anchor: { kind: 'session' }, body: 'Forbidden' },
      ],
      ['POST', `/api/tasks/${taskId}/locks`, { path: 'src/secret.ts' }],
      ['GET', `/api/tasks/${taskId}/activity`, {}],
      ['GET', `/api/tasks/${taskId}/changes`, {}],
      ['GET', `/api/tasks/${taskId}/replay`, {}],
      ['POST', `/api/tasks/${taskId}/machine-retry`, {}],
      [
        'POST',
        `/api/tasks/${taskId}/machine-delegate`,
        { machine: 'auto', instructions: 'Forbidden' },
      ],
      ['POST', `/api/tasks/${taskId}/machine-cancel`, {}],
      ['POST', `/api/tasks/${taskId}/steer`, { laneUserId: collaborator.id, text: 'Forbidden' }],
    ] as const)
      expect((await api(legacyUser.token, method, url, payload)).status, `${method} ${url}`).toBe(
        404,
      );
    expect((await api(outsider.token, 'GET', `/api/tasks/${taskId}/plan`)).status).toBe(404);

    // Explicit project participants can use the collaboration surfaces inside their project.
    const added = await api(collaborator.token, 'POST', `/api/tasks/${taskId}/plan/steps`, {
      steps: [{ title: 'Project-scoped step', ownerId: collaborator.id }],
    });
    expect(added.status).toBe(200);
    expect(added.body.plan.steps[0]).toMatchObject({
      title: 'Project-scoped step',
      ownerId: collaborator.id,
    });
    const stepId = added.body.plan.steps[0].id as string;
    expect(
      (await api(collaborator.token, 'PATCH', `/api/plan-steps/${stepId}`, { status: 'doing' }))
        .status,
    ).toBe(200);
    expect(
      (
        await api(collaborator.token, 'POST', `/api/workspaces/${workspaceId}/comments`, {
          taskId,
          anchor: { kind: 'session' },
          body: 'Project-scoped comment',
        })
      ).status,
    ).toBe(200);
    const comments = await api(
      collaborator.token,
      'GET',
      `/api/workspaces/${workspaceId}/comments?taskId=${taskId}`,
    );
    expect(comments.status).toBe(200);
    expect(comments.body.comments.map((c: { body: string }) => c.body)).toContain(
      'Project-scoped comment',
    );
    expect(
      (
        await api(collaborator.token, 'POST', `/api/tasks/${taskId}/locks`, {
          path: 'src/project.ts',
        })
      ).status,
    ).toBe(200);
    expect(
      (await api(collaborator.token, 'GET', `/api/workspaces/${workspaceId}/locks`)).status,
    ).toBe(200);
    expect(
      (await api(collaborator.token, 'GET', `/api/workspaces/${workspaceId}/flow`)).status,
    ).toBe(200);

    // Full organization membership remains implicit project access.
    for (const url of [
      `/api/tasks/${taskId}/plan`,
      `/api/tasks/${taskId}/transcript`,
      `/api/tasks/${taskId}/replay`,
    ])
      expect((await api(fullMember.token, 'GET', url)).status, url).toBe(200);
  });

  it('filters project session realtime events per workspace subscriber and reconnect journal', async () => {
    const legacyUser = await login('project-realtime-legacy', '8', 'realtime-legacy@example.com');
    await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/invites`, {
      githubLogin: 'project-realtime-legacy',
      role: 'editor',
    });
    const created = await api(collaborator.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      projectId,
      title: 'Project realtime isolation',
      branch: 'kovan/project-realtime-isolation',
    });
    expect(created.status).toBe(200);
    const taskId = created.body.task.id as string;

    const workspaceWatcher = await connect(h, legacyUser.token);
    await workspaceWatcher.waitFor((m) => m.type === 'welcome');
    workspaceWatcher.send({ type: 'subscribe', workspaceId });
    const legacySub = await workspaceWatcher.waitFor<{ type: string; epoch: string; seq: number }>(
      (m) => m.type === 'subscribed',
    );

    const fullWatcher = await connect(h, fullMember.token);
    await fullWatcher.waitFor((m) => m.type === 'welcome');
    fullWatcher.send({ type: 'subscribe', workspaceId });
    const fullSub = await fullWatcher.waitFor<{ type: string; epoch: string; seq: number }>(
      (m) => m.type === 'subscribed',
    );

    const collaboratorWatcher = await connect(h, collaborator.token);
    await collaboratorWatcher.waitFor((m) => m.type === 'welcome');
    collaboratorWatcher.send({ type: 'subscribe', workspaceId });
    const collaboratorSub = await collaboratorWatcher.waitFor<{
      type: string;
      epoch: string;
      seq: number;
    }>((m) => m.type === 'subscribed');

    const sessionWatcher = await connect(h, collaborator.token);
    await sessionWatcher.waitFor((m) => m.type === 'welcome');
    sessionWatcher.send({ type: 'task.subscribe', taskId });
    await sessionWatcher.waitFor((m) => m.type === 'task.snapshot');

    workspaceWatcher.messages.length = 0;
    fullWatcher.messages.length = 0;
    collaboratorWatcher.messages.length = 0;

    // Project-aware workspace subscriptions are not legacy presence memberships.
    collaboratorWatcher.send({ type: 'presence', status: 'active', workspaceId });
    const legacyPresence = await workspaceWatcher.waitFor<{
      online?: { userId: string }[];
    }>((m) => m.type === 'presence');
    expect(legacyPresence.online?.some((p) => p.userId === collaborator.id)).toBe(false);
    expect(legacyPresence.online?.some((p) => p.userId === fullMember.id)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fullWatcher.messages.some((m) => m.type === 'presence')).toBe(false);
    expect(collaboratorWatcher.messages.some((m) => m.type === 'presence')).toBe(false);

    const added = await api(collaborator.token, 'POST', `/api/tasks/${taskId}/plan/steps`, {
      steps: [{ title: 'Realtime isolation step' }],
    });
    expect(added.status).toBe(200);
    const projectPlan = (m: { type: string; [k: string]: unknown }) =>
      m.type === 'plan' && (m['plan'] as { taskId?: string } | undefined)?.taskId === taskId;
    await sessionWatcher.waitFor(projectPlan);
    await fullWatcher.waitFor(projectPlan);
    await collaboratorWatcher.waitFor(projectPlan);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(
      workspaceWatcher.messages.filter(
        (m) =>
          ['session', 'plan', 'activity', 'comment', 'approval', 'outcome'].includes(m.type) &&
          JSON.stringify(m).includes(taskId),
      ),
    ).toEqual([]);

    // Reconnect journals use the same per-recipient project filter rather than a shared payload.
    for (const [token, since, expectProject] of [
      [legacyUser.token, legacySub, false],
      [fullMember.token, fullSub, true],
      [collaborator.token, collaboratorSub, true],
    ] as const) {
      const replay = await connect(h, token);
      await replay.waitFor((m) => m.type === 'welcome');
      replay.send({ type: 'subscribe', workspaceId, since });
      const subscribed = await replay.waitFor<{ replayBase?: number }>(
        (m) => m.type === 'subscribed',
      );
      expect(subscribed.replayBase).toBe(since.seq);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(replay.messages.some(projectPlan), `project replay for ${token}`).toBe(expectProject);
      replay.close();
    }
    // Projectless sessions no longer exist: they land in the workspace's default project.
    // Full organization members may see every project, the default included — so they DO
    // receive it now — while project-only collaborators, who hold no default-project
    // participation and no legacy membership, still must not.
    const unlinked = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
      title: 'Legacy realtime isolation',
      branch: 'kovan/legacy-realtime-isolation',
    });
    expect(unlinked.status).toBe(200);
    const unlinkedId = unlinked.body.task.id as string;
    await workspaceWatcher.waitFor(
      (m) => m.type === 'task' && JSON.stringify(m).includes(unlinkedId),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fullWatcher.messages.some((m) => JSON.stringify(m).includes(unlinkedId))).toBe(true);
    expect(collaboratorWatcher.messages.some((m) => JSON.stringify(m).includes(unlinkedId))).toBe(
      false,
    );

    // Unlinked workspace-wide collaboration events remain legacy-only even though project
    // participants may hold a workspace subscription for project fanout.
    const workspaceComment = await api(
      alice.token,
      'POST',
      `/api/workspaces/${workspaceId}/comments`,
      {
        anchor: { kind: 'session' },
        body: 'Realtime legacy workspace note',
      },
    );
    expect(workspaceComment.status).toBe(200);
    await workspaceWatcher.waitFor(
      (m) => m.type === 'comment' && JSON.stringify(m).includes('Realtime legacy workspace note'),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(
      fullWatcher.messages.some(
        (m) => m.type === 'comment' && JSON.stringify(m).includes('Realtime legacy workspace note'),
      ),
    ).toBe(false);
    expect(
      collaboratorWatcher.messages.some(
        (m) => m.type === 'comment' && JSON.stringify(m).includes('Realtime legacy workspace note'),
      ),
    ).toBe(false);

    // Removing a legacy workspace seat must not drop a subscription the collaborator still
    // needs for project-scoped fanout.
    const addedLegacySeat = await api(
      alice.token,
      'POST',
      `/api/workspaces/${workspaceId}/invites`,
      {
        githubLogin: 'collaborator',
        role: 'editor',
      },
    );
    expect(addedLegacySeat.status).toBe(201);
    const removedLegacySeat = await api(
      alice.token,
      'DELETE',
      `/api/workspaces/${workspaceId}/members/${collaborator.id}`,
    );
    expect(removedLegacySeat.status).toBe(200);
    collaboratorWatcher.messages.length = 0;
    const afterRemoval = await api(collaborator.token, 'POST', `/api/tasks/${taskId}/plan/steps`, {
      steps: [{ title: 'Realtime project step after legacy removal' }],
    });
    expect(afterRemoval.status).toBe(200);
    await collaboratorWatcher.waitFor(projectPlan);

    workspaceWatcher.close();
    fullWatcher.close();
    collaboratorWatcher.close();
    sessionWatcher.close();
  });

  it('does not let a different verified account accept an email invitation', async () => {
    const invited = await api(fullMember.token, 'POST', `/api/projects/${projectId}/invites`, {
      email: 'project-recipient@example.com',
    });
    const wrongToken = new URL(invited.body.invite.link as string).searchParams.get('t')!;
    const accepted = await api(outsider.token, 'POST', '/api/project-invites/accept', {
      token: wrongToken,
    });
    expect(accepted.status).toBe(403);
  });

  it('does not let collaborators manage invitations or enumerate organization members through projects', async () => {
    const participants = await api(
      collaborator.token,
      'GET',
      `/api/projects/${projectId}/participants`,
    );
    expect(participants.status).toBe(200);
    expect(participants.body.participants.length).toBeGreaterThan(0);
    expect(
      participants.body.participants.every((p: { email: string | null }) => p.email === null),
    ).toBe(true);
    expect(participants.body.participants.map((p: { userId: string }) => p.userId)).toContain(
      collaborator.id,
    );

    expect(
      (
        await api(collaborator.token, 'POST', `/api/projects/${projectId}/invites`, {
          email: 'someone@example.com',
        })
      ).status,
    ).toBe(403);
    expect(
      (await api(collaborator.token, 'GET', `/api/projects/${projectId}/invites`)).status,
    ).toBe(403);
  });

  it('lets organization admins manage a project they did not create', async () => {
    const adminLogin = await login('admin', '5', 'admin@example.com');
    await h.ctx.db
      .insert(orgMembers)
      .values({ orgId: alice.orgId, userId: adminLogin.user.id, role: 'admin' });
    const updated = await api(adminLogin.token, 'PATCH', `/api/projects/${projectId}`, {
      summary: 'Admin-maintained collaboration',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.project.summary).toBe('Admin-maintained collaboration');

    const invited = await api(adminLogin.token, 'POST', `/api/projects/${projectId}/invites`, {
      email: 'other@example.com',
    });
    expect(invited.status).toBe(201);
  });

  it('expired invitations cannot be accepted', async () => {
    const invited = await api(fullMember.token, 'POST', `/api/projects/${projectId}/invites`, {
      email: 'expired-project@example.com',
    });
    const expiredToken = new URL(invited.body.invite.link as string).searchParams.get('t')!;
    await h.ctx.db
      .update(projectInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(projectInvites.id, invited.body.invite.id));
    const accepted = await api(collaborator.token, 'POST', '/api/project-invites/accept', {
      token: expiredToken,
    });
    expect(accepted.status).toBe(409);
  });

  it('revokes invitations and reports revoked links honestly', async () => {
    const invited = await api(fullMember.token, 'POST', `/api/projects/${projectId}/invites`, {
      email: 'revoked@example.com',
    });
    const inviteId = invited.body.invite.id as string;
    const revokedToken = new URL(invited.body.invite.link as string).searchParams.get('t')!;
    expect(
      (await api(fullMember.token, 'DELETE', `/api/projects/${projectId}/invites/${inviteId}`))
        .status,
    ).toBe(200);
    const lookup = await h.app.inject({
      method: 'GET',
      url: `/api/project-invites/lookup?t=${revokedToken}`,
    });
    expect(lookup.json().status).toBe('revoked');
    const accepted = await api(collaborator.token, 'POST', '/api/project-invites/accept', {
      token: revokedToken,
    });
    expect(accepted.status).toBe(409);
  });
});

it('routes projectless session creation into the workspace default project', async () => {
  // The default project exists from workspace creation, in implementation mode.
  const list = await api(alice.token, 'GET', `/api/workspaces/${workspaceId}/projects`);
  const fallback = (
    list.body.projects as { id: string; isDefault?: boolean; mode: string; name: string }[]
  ).find((x) => x.name === 'lab');
  expect(fallback).toBeTruthy();
  expect(fallback!.mode).toBe('implementation');

  // Creating a session without a project lands there — the zero-friction path.
  const made = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
    title: 'Zero-friction work',
    branch: 'kovan/zero-friction',
  });
  expect(made.status).toBeLessThan(300);
  expect(made.body.task.projectId).toBe(fallback!.id);

  // A legacy workspace member — no org role beyond collaborator, no project participation —
  // still reaches the work in the default project, exactly the bridge it exists to be.
  const legacyUser = await login('legacy-bridge', '8', 'legacy-bridge@example.com');
  await h.ctx.db
    .insert(orgMembers)
    .values({
      orgId: alice.orgId,
      userId: legacyUser.user.id,
      role: 'collaborator',
    })
    .onConflictDoNothing();
  await h.ctx.db
    .update(orgMembers)
    .set({ role: 'collaborator' })
    .where(and(eq(orgMembers.orgId, alice.orgId), eq(orgMembers.userId, legacyUser.user.id)));
  await h.ctx.db
    .insert(workspaceMembers)
    .values({
      workspaceId,
      userId: legacyUser.user.id,
      role: 'editor',
    })
    .onConflictDoNothing();
  const seen = await api(legacyUser.token, 'GET', `/api/tasks/${made.body.task.id}`);
  expect(seen.status).toBe(200);

  // But the default-project bridge does not leak into explicit projects: one made
  // for the purpose stays invisible to the same legacy member.
  const explicitProject = await createProject(fullMember.token, 'Explicit bridge check');
  const explicit = await api(
    legacyUser.token,
    'GET',
    `/api/projects/${explicitProject.body.project.id}`,
  );
  expect(explicit.status).toBe(404);
});
