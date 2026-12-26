import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orgMembers, projectInvites } from './db/schema.js';
import { auth, oauthLogin, startHarness, type Harness } from './test/harness.js';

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
    expect(list.body.projects).toHaveLength(1);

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
    const created = await api(
      collaborator.token,
      'POST',
      `/api/workspaces/${workspaceId}/sessions`,
      {
        projectId,
        title: 'Project session',
        branch: 'kovan/project-session',
      },
    );
    expect(created.status).toBe(200);
    expect(created.body.session.projectId).toBe(projectId);

    const listed = await api(collaborator.token, 'GET', `/api/workspaces/${workspaceId}/sessions`);
    expect(listed.status).toBe(200);
    expect(listed.body.sessions.map((s: { id: string }) => s.id)).toEqual([
      created.body.session.id,
    ]);
    expect(
      (await api(collaborator.token, 'GET', `/api/sessions/${created.body.session.id}`)).status,
    ).toBe(200);
    expect(
      (
        await api(collaborator.token, 'POST', `/api/sessions/${created.body.session.id}/join`, {
          mode: 'watch',
        })
      ).status,
    ).toBe(200);
    expect(
      (await api(outsider.token, 'GET', `/api/sessions/${created.body.session.id}`)).status,
    ).toBe(404);

    const legacy = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/sessions`, {
      title: 'Legacy workspace session',
      branch: 'kovan/legacy-workspace-session',
    });
    expect(legacy.status).toBe(200);
    const afterLegacy = await api(
      collaborator.token,
      'GET',
      `/api/workspaces/${workspaceId}/sessions`,
    );
    expect(afterLegacy.body.sessions.map((s: { id: string }) => s.id)).toEqual([
      created.body.session.id,
    ]);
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
