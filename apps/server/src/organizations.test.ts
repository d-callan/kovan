import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orgInvites, orgMembers, projectParticipants, workspaceMembers } from './db/schema.js';
import { auth, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: { token: string; id: string; orgId: string };
let bob: { token: string; id: string };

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
  h = await startHarness({ ACCESS_MODE: 'closed', BOOTSTRAP_ORG_NAME: 'Computation Lab' });
  const a = await login('alice', '1', 'alice@example.com');
  alice = { token: a.token, id: a.user.id, orgId: '' };
  alice.orgId = (await api(alice.token, 'GET', '/api/me')).body.orgs[0].id;
  const b = await login('bob', '2', 'bob@example.com');
  bob = { token: b.token, id: b.user.id };
});

afterAll(async () => {
  await h.close();
});

describe('closed organization bootstrap', () => {
  it('makes only the first person owner of the bootstrap organization', async () => {
    const mine = await api(alice.token, 'GET', '/api/me');
    expect(mine.body.orgs).toEqual([
      expect.objectContaining({ name: 'Computation Lab', role: 'owner' }),
    ]);
    const bobs = await api(bob.token, 'GET', '/api/me');
    expect(bobs.body.orgs).toEqual([]);
    expect((await api(bob.token, 'POST', '/api/orgs', { name: 'another' })).status).toBe(403);
  });
});

describe('organization invitations and membership classes', () => {
  let token: string;

  it('invites a full member by email without exposing the organization directory publicly', async () => {
    const res = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/invites`, {
      email: 'bob@example.com',
      role: 'member',
      expiresInDays: 5,
    });
    expect(res.status).toBe(201);
    expect(res.body.invite).toMatchObject({ email: 'bob@example.com', role: 'member' });
    token = new URL(res.body.invite.link as string).searchParams.get('t')!;

    const lookup = await h.app.inject({ method: 'GET', url: `/api/org-invites/lookup?t=${token}` });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json()).toMatchObject({
      status: 'pending',
      organizationName: 'Computation Lab',
      inviterName: 'Alice',
      role: 'member',
      sentTo: 'bob@example.com',
    });
    expect(lookup.json()).not.toHaveProperty('members');
  });

  it('acceptance creates full membership explicitly', async () => {
    const accepted = await api(bob.token, 'POST', '/api/org-invites/accept', { token });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      orgId: alice.orgId,
      organizationName: 'Computation Lab',
      role: 'member',
    });
    const me = await api(bob.token, 'GET', '/api/me');
    expect(me.body.orgs).toEqual([expect.objectContaining({ id: alice.orgId, role: 'member' })]);
  });

  it('lets full members see names but only admins see emails; collaborators cannot list the directory', async () => {
    const asBob = await api(bob.token, 'GET', `/api/orgs/${alice.orgId}/members`);
    expect(asBob.status).toBe(200);
    expect(asBob.body.members.map((m: { userId: string }) => m.userId)).toContain(alice.id);
    expect(asBob.body.members.every((m: { email: string | null }) => m.email === null)).toBe(true);

    const asAlice = await api(alice.token, 'GET', `/api/orgs/${alice.orgId}/members`);
    expect(
      asAlice.body.members.some((m: { email: string | null }) => m.email === 'bob@example.com'),
    ).toBe(true);

    const carol = await login('carol', '3', 'carol@example.com');
    await h.ctx.db
      .insert(orgMembers)
      .values({ orgId: alice.orgId, userId: carol.user.id, role: 'collaborator' });
    expect((await api(carol.token, 'GET', `/api/orgs/${alice.orgId}/members`)).status).toBe(403);
  });

  it('enforces owner/admin management boundaries and protects the last owner', async () => {
    expect(
      (
        await api(bob.token, 'POST', `/api/orgs/${alice.orgId}/invites`, {
          email: 'dana@example.com',
          role: 'member',
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}/members/${bob.id}`, {
          role: 'admin',
        })
      ).status,
    ).toBe(200);

    const memberInvite = await api(bob.token, 'POST', `/api/orgs/${alice.orgId}/invites`, {
      email: 'dana@example.com',
      role: 'member',
    });
    expect(memberInvite.status).toBe(201);
    expect(
      (
        await api(bob.token, 'POST', `/api/orgs/${alice.orgId}/invites`, {
          email: 'eve@example.com',
          role: 'admin',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(bob.token, 'PATCH', `/api/orgs/${alice.orgId}/members/${alice.id}`, {
          role: 'member',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}/members/${alice.id}`, {
          role: 'member',
        })
      ).status,
    ).toBe(409);
  });

  it('accepting a full-member invitation upgrades collaborator access without downgrading later', async () => {
    const carolMe = await h.ctx.db
      .select()
      .from(orgMembers)
      .where(eq(orgMembers.role, 'collaborator'));
    expect(carolMe).toHaveLength(1);
    const invite = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/invites`, {
      email: 'carol@example.com',
      role: 'member',
    });
    expect(invite.status).toBe(201);
    const inviteToken = new URL(invite.body.invite.link as string).searchParams.get('t')!;
    const carolToken = (
      await oauthLogin(h, 'github', 'carol-again', {
        providerUserId: '3',
        login: 'carol',
        name: 'Carol',
        email: 'carol@example.com',
        emailVerified: true,
      })
    ).token;
    const accepted = await api(carolToken, 'POST', '/api/org-invites/accept', {
      token: inviteToken,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.role).toBe('member');
  });

  it('removing organization membership also removes legacy workspace and project access rows', async () => {
    const frank = await login('frank', '6', 'frank@example.com');
    const workspace = await api(alice.token, 'POST', '/api/workspaces', {
      orgId: alice.orgId,
      name: 'revocation-check',
      repoUrl: null,
    });
    expect(workspace.status).toBe(201);
    const workspaceId = workspace.body.workspace.id as string;
    const project = await api(alice.token, 'POST', `/api/workspaces/${workspaceId}/projects`, {
      name: 'revocation project',
      summary: '',
    });
    expect(project.status).toBe(201);
    await h.ctx.db.insert(orgMembers).values({
      orgId: alice.orgId,
      userId: frank.user.id,
      role: 'collaborator',
    });
    await h.ctx.db.insert(workspaceMembers).values({
      workspaceId,
      userId: frank.user.id,
      role: 'editor',
    });
    await h.ctx.db.insert(projectParticipants).values({
      projectId: project.body.project.id,
      userId: frank.user.id,
      role: 'participant',
    });

    expect(
      (await api(alice.token, 'DELETE', `/api/orgs/${alice.orgId}/members/${frank.user.id}`))
        .status,
    ).toBe(200);
    expect(
      await h.ctx.db
        .select()
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, frank.user.id)),
    ).toEqual([]);
    expect(
      await h.ctx.db
        .select()
        .from(projectParticipants)
        .where(eq(projectParticipants.userId, frank.user.id)),
    ).toEqual([]);
  });

  it('expires and revokes organization invitations honestly', async () => {
    const invite = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/invites`, {
      email: 'expired@example.com',
      role: 'member',
    });
    const inviteToken = new URL(invite.body.invite.link as string).searchParams.get('t')!;
    await h.ctx.db
      .update(orgInvites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(orgInvites.id, invite.body.invite.id));
    const lookup = await h.app.inject({
      method: 'GET',
      url: `/api/org-invites/lookup?t=${inviteToken}`,
    });
    expect(lookup.json().status).toBe('expired');

    const revoked = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/invites`, {
      email: 'revoked@example.com',
      role: 'member',
    });
    expect(
      (
        await api(
          alice.token,
          'DELETE',
          `/api/orgs/${alice.orgId}/invites/${revoked.body.invite.id}`,
        )
      ).status,
    ).toBe(200);
  });
});
