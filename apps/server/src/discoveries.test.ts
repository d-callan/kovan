import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { machineRuns, orgMembers, tasks as sessionRows } from './db/schema.js';
import { auth, connect, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
let alice: { token: string; id: string; orgId: string };
let member: { token: string; id: string };
let collaborator: { token: string; id: string };
let outsider: { token: string; id: string };
let brainwavesWorkspaceId: string;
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

  const brainwaves = await api(alice.token, 'POST', '/api/workspaces', {
    orgId: alice.orgId,
    name: 'brainwaves',
    repoUrl: 'github.com/acme/brainwaves',
  });
  expect(brainwaves.status).toBe(201);
  brainwavesWorkspaceId = brainwaves.body.workspace.id;

  const otherOrg = await api(outsider.token, 'POST', '/api/orgs', { name: 'Other lab' });
  expect(otherOrg.status).toBe(200);
  const other = await api(outsider.token, 'POST', '/api/workspaces', {
    orgId: otherOrg.body.org.id,
    name: 'other brainwaves',
    repoUrl: 'github.com/acme/other-brainwaves',
  });
  expect(other.status).toBe(201);
  otherWorkspaceId = other.body.workspace.id;
});

afterAll(async () => {
  await h.close();
});

describe('brainwaves repository configuration', () => {
  it('is organization settings, validates same-organization workspaces, and gates creation', async () => {
    const before = await api(alice.token, 'GET', `/api/orgs/${alice.orgId}`);
    expect(before.body.org.brainwavesWorkspaceId).toBeNull();

    const premature = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
      title: 'Selection from alignment',
    });
    expect(premature.status).toBe(409);

    expect(
      (
        await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
          brainwavesWorkspaceId: otherWorkspaceId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(member.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
          brainwavesWorkspaceId,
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
          brainwavesWorkspaceId: noRepo.body.workspace.id,
        })
      ).status,
    ).toBe(400);

    const configured = await api(alice.token, 'PATCH', `/api/orgs/${alice.orgId}`, {
      brainwavesWorkspaceId,
    });
    expect(configured.status).toBe(200);
    expect(configured.body.org.brainwavesWorkspaceId).toBe(brainwavesWorkspaceId);
  });
});

describe('discovery object and authorization', () => {
  let discoveryId: string;

  it('creates an organization-scoped exploration with a stable brainwaves directory', async () => {
    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
      title: 'Can we detect selection?',
      summary: 'Look for selection pressure in alignment trajectories.',
    });
    expect(created.status).toBe(201);
    discoveryId = created.body.discovery.id;
    expect(created.body.discovery).toMatchObject({
      orgId: alice.orgId,
      brainwavesWorkspaceId,
      title: 'Can we detect selection?',
      status: 'active',
      access: 'owner',
      canManage: true,
      graduatedWorkspaceId: null,
    });
    expect(created.body.discovery.directory).toMatch(/^can-we-detect-selection-[0-9a-f]{8}$/);

    const participants = await api(
      alice.token,
      'GET',
      `/api/discoveries/${discoveryId}/participants`,
    );
    expect(participants.body.participants).toEqual([
      expect.objectContaining({ userId: alice.id, role: 'owner' }),
    ]);
  });

  it('makes full organization membership implicit but keeps collaborators explicit', async () => {
    const asMember = await api(member.token, 'GET', `/api/discoveries/${discoveryId}`);
    expect(asMember.status).toBe(200);
    expect(asMember.body.discovery).toMatchObject({ access: 'organization', canManage: false });

    expect((await api(collaborator.token, 'GET', `/api/discoveries/${discoveryId}`)).status).toBe(
      404,
    );
    expect(
      (
        await api(collaborator.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
          title: 'Not allowed',
        })
      ).status,
    ).toBe(403);

    const added = await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/participants`, {
      userId: collaborator.id,
      role: 'participant',
    });
    expect(added.status).toBe(201);
    const asCollaborator = await api(collaborator.token, 'GET', `/api/discoveries/${discoveryId}`);
    expect(asCollaborator.status).toBe(200);
    expect(asCollaborator.body.discovery).toMatchObject({
      access: 'participant',
      canManage: false,
    });

    const list = await api(collaborator.token, 'GET', `/api/orgs/${alice.orgId}/discoveries`);
    expect(list.body.discoveries.map((d: { id: string }) => d.id)).toEqual([discoveryId]);
  });

  it('hides discoveries outside the organization and constrains participant management', async () => {
    expect((await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}`)).status).toBe(404);
    expect((await api(outsider.token, 'GET', `/api/orgs/${alice.orgId}/discoveries`)).status).toBe(
      404,
    );

    expect(
      (
        await api(member.token, 'POST', `/api/discoveries/${discoveryId}/participants`, {
          userId: outsider.id,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/participants`, {
          userId: outsider.id,
        })
      ).status,
    ).toBe(404);

    const participantRows = await api(
      collaborator.token,
      'GET',
      `/api/discoveries/${discoveryId}/participants`,
    );
    expect(participantRows.status).toBe(200);
    expect(
      participantRows.body.participants.every((p: { email: string | null }) => p.email === null),
    ).toBe(true);
  });

  it('lets only managers edit metadata and lifecycle', async () => {
    expect(
      (
        await api(member.token, 'PATCH', `/api/discoveries/${discoveryId}`, {
          title: 'Member edit',
        })
      ).status,
    ).toBe(403);
    expect(
      (await api(collaborator.token, 'POST', `/api/discoveries/${discoveryId}/abandon`)).status,
    ).toBe(403);

    const updated = await api(alice.token, 'PATCH', `/api/discoveries/${discoveryId}`, {
      title: 'Detecting selection',
      summary: 'A sharper question.',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.discovery).toMatchObject({
      title: 'Detecting selection',
      summary: 'A sharper question.',
      directory: expect.stringMatching(/^can-we-detect-selection-/),
    });

    const abandoned = await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/abandon`);
    expect(abandoned.status).toBe(200);
    expect(abandoned.body.discovery.status).toBe('abandoned');
    expect(abandoned.body.discovery.abandonedAt).not.toBeNull();

    expect(
      (
        await api(member.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
          body: 'Can we continue while abandoned?',
        })
      ).status,
    ).toBe(409);

    const reopened = await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/reopen`);
    expect(reopened.status).toBe(200);
    expect(reopened.body.discovery).toMatchObject({ status: 'active', abandonedAt: null });
  });

  it('keeps a durable conversation visible to everyone with discovery access', async () => {
    expect(
      (await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/messages`)).status,
    ).toBe(404);
    const first = await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
      body: 'What evidence would change our minds?',
    });
    expect(first.status).toBe(201);
    const second = await api(member.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
      body: 'A null result on the simplest alignment probes.',
    });
    expect(second.status).toBe(201);
    const messages = await api(
      collaborator.token,
      'GET',
      `/api/discoveries/${discoveryId}/messages`,
    );
    expect(messages.status).toBe(200);
    expect(messages.body.messages.map((m: { body: string }) => m.body)).toEqual([
      'What evidence would change our minds?',
      'A null result on the simplest alignment probes.',
    ]);
    expect(messages.body.messages[1]).toMatchObject({ userId: member.id, name: 'Member' });
  });

  it('stores Markdown notes as revisions with honest conflict behavior', async () => {
    expect((await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/note`)).status).toBe(
      404,
    );
    const initial = await api(member.token, 'GET', `/api/discoveries/${discoveryId}/note`);
    expect(initial.body.note).toMatchObject({ revision: 0, body: '' });

    const saved = await api(member.token, 'PUT', `/api/discoveries/${discoveryId}/note`, {
      baseRevision: 0,
      body: '# Hypothesis\n\nSelection leaves a measurable trace.',
    });
    expect(saved.status).toBe(200);
    expect(saved.body.note).toMatchObject({ revision: 1, authorUserId: member.id });

    const stale = await api(alice.token, 'PUT', `/api/discoveries/${discoveryId}/note`, {
      baseRevision: 0,
      body: '# conflicting edit',
    });
    expect(stale.status).toBe(409);
    const current = await api(alice.token, 'PUT', `/api/discoveries/${discoveryId}/note`, {
      baseRevision: 1,
      body: '# Hypothesis\n\nSelection leaves a measurable trace.\n\n## Open questions',
    });
    expect(current.status).toBe(200);
    expect(current.body.note.revision).toBe(2);
  });

  it('tracks explicit research questions through answer, abandonment and reopening', async () => {
    expect(
      (await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/questions`)).status,
    ).toBe(404);
    const created = await api(member.token, 'POST', `/api/discoveries/${discoveryId}/questions`, {
      title: 'Does probe accuracy transfer?',
      body: 'Check the smallest alignment probe first.',
    });
    expect(created.status).toBe(201);
    const questionId = created.body.question.id;
    expect(created.body.question).toMatchObject({ status: 'open', createdBy: member.id });

    const edited = await api(
      collaborator.token,
      'PATCH',
      `/api/discovery-questions/${questionId}`,
      {
        body: 'Check the smallest two alignment probes first.',
      },
    );
    expect(edited.status).toBe(200);
    const answered = await api(
      alice.token,
      'POST',
      `/api/discovery-questions/${questionId}/answer`,
      {
        answer: 'Only partially; the transfer gap is itself signal.',
      },
    );
    expect(answered.status).toBe(200);
    expect(answered.body.question).toMatchObject({ status: 'answered' });
    expect(
      (
        await api(member.token, 'PATCH', `/api/discovery-questions/${questionId}`, {
          title: 'too late',
        })
      ).status,
    ).toBe(409);

    const abandoned = await api(
      member.token,
      'POST',
      `/api/discovery-questions/${questionId}/abandon`,
    );
    expect(abandoned.body.question.status).toBe('abandoned');
    const reopened = await api(
      alice.token,
      'POST',
      `/api/discovery-questions/${questionId}/reopen`,
    );
    expect(reopened.body.question).toMatchObject({
      status: 'answered',
      answer: 'Only partially; the transfer gap is itself signal.',
    });

    const questions = await api(
      collaborator.token,
      'GET',
      `/api/discoveries/${discoveryId}/questions`,
    );
    expect(questions.body.questions).toHaveLength(1);
  });

  it('records explicit decisions without rewriting their outcomes', async () => {
    expect(
      (await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/decisions`)).status,
    ).toBe(404);
    const created = await api(member.token, 'POST', `/api/discoveries/${discoveryId}/decisions`, {
      title: 'Start with linear probes',
      body: 'They are cheap, interpretable, and easy to falsify.',
    });
    expect(created.status).toBe(201);
    const decisionId = created.body.decision.id;
    const edited = await api(
      collaborator.token,
      'PATCH',
      `/api/discovery-decisions/${decisionId}`,
      {
        body: 'They are cheap, interpretable, and easy to falsify on small corpora.',
      },
    );
    expect(edited.status).toBe(200);

    const decided = await api(
      alice.token,
      'POST',
      `/api/discovery-decisions/${decisionId}/decide`,
      {
        resolution: 'Yes: use linear probes for the first pass before anything nonlinear.',
      },
    );
    expect(decided.body.decision).toMatchObject({ status: 'decided' });
    expect(
      (
        await api(member.token, 'PATCH', `/api/discovery-decisions/${decisionId}`, {
          title: 'rewrite history',
        })
      ).status,
    ).toBe(409);
    const superseded = await api(
      alice.token,
      'POST',
      `/api/discovery-decisions/${decisionId}/supersede`,
      { resolution: 'Superseded once nonlinear interaction effects became the object of study.' },
    );
    expect(superseded.body.decision).toMatchObject({
      status: 'superseded',
      outcome: 'Yes: use linear probes for the first pass before anything nonlinear.',
      supersededReason: 'Superseded once nonlinear interaction effects became the object of study.',
    });
    expect(superseded.body.decision.resolvedAt).not.toBeNull();
    expect(superseded.body.decision.supersededAt).not.toBeNull();
  });

  it('tracks experiment proposals from proposal through evidence capture', async () => {
    expect(
      (await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/experiment-proposals`))
        .status,
    ).toBe(404);
    const created = await api(
      collaborator.token,
      'POST',
      `/api/discoveries/${discoveryId}/experiment-proposals`,
      {
        title: 'Probe transfer sweep',
        hypothesis: 'Transfer failure increases with alignment strength.',
        method: 'Train small linear probes across three strengths and compare holdout accuracy.',
      },
    );
    expect(created.status).toBe(201);
    const proposalId = created.body.proposal.id;
    const accepted = await api(
      alice.token,
      'POST',
      `/api/discovery-experiment-proposals/${proposalId}/accept`,
      { resolution: 'Small enough to run as a scratch experiment.' },
    );
    expect(accepted.body.proposal.status).toBe('accepted');
    expect(
      (
        await api(member.token, 'PATCH', `/api/discovery-experiment-proposals/${proposalId}`, {
          method: 'change the method after acceptance',
        })
      ).status,
    ).toBe(409);
    const completed = await api(
      member.token,
      'POST',
      `/api/discovery-experiment-proposals/${proposalId}/complete`,
      {
        resolution: 'Observed a monotone transfer gap; raw notebook output is linked in the notes.',
      },
    );
    expect(completed.body.proposal).toMatchObject({
      status: 'completed',
      review: 'Small enough to run as a scratch experiment.',
      outcome: 'Observed a monotone transfer gap; raw notebook output is linked in the notes.',
    });
    expect(completed.body.proposal.reviewedAt).not.toBeNull();
    expect(completed.body.proposal.resolvedAt).not.toBeNull();
    expect(
      (
        await api(
          member.token,
          'POST',
          `/api/discovery-experiment-proposals/${proposalId}/complete`,
          {
            resolution: 'again',
          },
        )
      ).status,
    ).toBe(409);
  });

  it('aggregates the discovery home for application shells', async () => {
    const home = await api(member.token, 'GET', `/api/discoveries/${discoveryId}/home`);
    expect(home.status).toBe(200);
    expect(home.body.discovery).toMatchObject({ id: discoveryId, access: 'organization' });
    expect(home.body.participants.length).toBeGreaterThan(0);
    expect(home.body.messages).toHaveLength(2);
    expect(home.body.note.revision).toBe(2);
    expect(home.body.questions).toHaveLength(1);
    expect(home.body.decisions).toHaveLength(1);
    expect(home.body.experimentProposals).toHaveLength(1);
    expect((await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/home`)).status).toBe(
      404,
    );
  });

  it('fans discovery conversation and artifact invalidations out only to authorized users', async () => {
    const listener = await connect(h, member.token);
    const blocked = await connect(h, outsider.token);
    await listener.waitFor((m) => m.type === 'welcome');
    await blocked.waitFor((m) => m.type === 'welcome');

    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
      title: 'Realtime creation shelf',
    });
    expect(created.status).toBe(201);
    const creation = await listener.waitFor(
      (m) => m.type === 'discovery.changed' && m['discoveryId'] === created.body.discovery.id,
    );
    expect(creation['artifact']).toBe('discovery');

    const posted = await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
      body: 'Realtime should carry this line.',
    });
    expect(posted.status).toBe(201);
    const live = await listener.waitFor((m) => m.type === 'discovery.message');
    expect(live['message']).toMatchObject({ body: 'Realtime should carry this line.' });

    const saved = await api(alice.token, 'PUT', `/api/discoveries/${discoveryId}/note`, {
      baseRevision: 2,
      body: '# Hypothesis\n\nRealtime invalidation.',
    });
    expect(saved.status).toBe(200);
    const invalidation = await listener.waitFor(
      (m) => m.type === 'discovery.changed' && m['artifact'] === 'note',
    );
    expect(invalidation['discoveryId']).toBe(discoveryId);
    expect(blocked.messages.some((m) => m.type.startsWith('discovery.'))).toBe(false);
    listener.close();
    blocked.close();
  });

  it('dispatches discovery critique to persistent agent sessions and posts replies back', async () => {
    const agent = await api(
      alice.token,
      'POST',
      `/api/workspaces/${brainwavesWorkspaceId}/agents`,
      {
        name: 'Discovery Skeptic',
        model: 'default',
        instructions: 'Attack weak research assumptions.',
      },
    );
    expect(agent.status).toBeLessThan(300);
    const machineKey = (
      await api(alice.token, 'POST', `/api/workspaces/${brainwavesWorkspaceId}/api-keys`, {
        name: 'discovery-laptop',
        scopes: ['machine'],
      })
    ).body.token as string;
    const machine = await api(
      machineKey,
      'POST',
      `/api/workspaces/${brainwavesWorkspaceId}/machines`,
      {
        name: 'discovery-laptop',
        platform: 'linux-x64',
        slots: 2,
        agents: [{ name: 'antigravity', version: '1.0.0', ready: true, works: true, resume: true }],
        repos: [{ remote: 'github.com/acme/brainwaves', path: '/home/alice/brainwaves' }],
      },
    );
    expect(machine.status).toBe(200);

    const mention = await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
      body: '@Discovery Skeptic what assumption is weakest?',
    });
    expect(mention.status).toBe(201);
    await new Promise((r) => setTimeout(r, 400));

    const heartbeat = await api(
      machineKey,
      'POST',
      `/api/machines/${machine.body.machine.id}/heartbeat`,
      {
        slots: 2,
      },
    );
    expect(heartbeat.status).toBe(200);
    const handed = heartbeat.body.runs as { id: string; instructions?: string }[];
    expect(handed.length).toBeGreaterThan(0);
    expect(handed[0]!.instructions).toContain('what assumption is weakest?');
    expect(handed[0]!.instructions).toContain('Attack weak research assumptions');

    const [runRow] = await h.ctx.db
      .select()
      .from(machineRuns)
      .where(eq(machineRuns.id, handed[0]!.id));
    const [session] = await h.ctx.db
      .select()
      .from(sessionRows)
      .where(eq(sessionRows.id, runRow!.taskId));
    expect(session).toMatchObject({ discoveryId, kind: 'planning' });

    await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
      body: '@Discovery Skeptic and what measurement would falsify it?',
    });
    await new Promise((r) => setTimeout(r, 400));
    const sessionsForAgent = await h.ctx.db
      .select()
      .from(sessionRows)
      .where(eq(sessionRows.discoveryId, discoveryId));
    expect(sessionsForAgent.filter((x) => x.status === 'active')).toHaveLength(1);

    expect((await api(machineKey, 'POST', `/api/machine-runs/${handed[0]!.id}/claim`)).status).toBe(
      200,
    );
    expect(
      (
        await api(machineKey, 'POST', `/api/machine-runs/${handed[0]!.id}/report`, {
          outcome: 'started',
          processId: 'discovery-process',
        })
      ).status,
    ).toBe(200);
    const replied = await api(machineKey, 'POST', `/api/machine-runs/${handed[0]!.id}/reply`, {
      text: 'The weakest assumption is that the baseline is stationary.',
    });
    expect(replied.status).toBe(201);
    expect(replied.body.message).toMatchObject({
      discoveryId,
      userId: agent.body.agent.id,
      body: 'The weakest assumption is that the baseline is stationary.',
    });
    const messages = await api(member.token, 'GET', `/api/discoveries/${discoveryId}/messages`);
    expect(
      messages.body.messages.some((m: { body: string }) =>
        m.body.includes('baseline is stationary'),
      ),
    ).toBe(true);

    const foreign = await api(member.token, 'POST', `/api/discoveries/${discoveryId}/messages`, {
      body: '@Discovery Skeptic can you critique this too?',
    });
    expect(foreign.status).toBe(201);
    await new Promise((r) => setTimeout(r, 400));
    const requests = await api(
      alice.token,
      'GET',
      `/api/discoveries/${discoveryId}/agent-requests`,
    );
    const pending = requests.body.requests.find(
      (r: { status: string; mine: boolean }) => r.status === 'pending' && r.mine,
    );
    expect(pending).toBeTruthy();
    expect(
      (await api(outsider.token, 'GET', `/api/discoveries/${discoveryId}/agent-requests`)).status,
    ).toBe(404);
    const approved = await api(
      alice.token,
      'POST',
      `/api/discovery-agent-requests/${pending.id}/answer`,
      {
        approve: true,
      },
    );
    expect(approved.status).toBe(200);
    const instructions = await h.ctx.db
      .select({ instructions: machineRuns.instructions })
      .from(machineRuns);
    expect(instructions.some((r) => r.instructions?.includes('critique this too?'))).toBe(true);
  });

  it('does not delete the brainwaves workspace out from under discovery history', async () => {
    expect(
      (await api(alice.token, 'DELETE', `/api/workspaces/${brainwavesWorkspaceId}`)).status,
    ).toBe(409);
    expect((await api(alice.token, 'GET', `/api/discoveries/${discoveryId}`)).status).toBe(200);
  });

  it('does not let workspace-scoped service credentials widen into organization discoveries', async () => {
    const workspaceKey = await api(
      alice.token,
      'POST',
      `/api/workspaces/${brainwavesWorkspaceId}/api-keys`,
      {
        name: 'brainwaves machine key',
        scopes: ['read', 'machine'],
      },
    );
    expect(workspaceKey.status).toBe(200);
    expect(
      (await api(workspaceKey.body.token, 'GET', `/api/discoveries/${discoveryId}`)).status,
    ).toBe(404);

    const orgKey = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/api-keys`, {
      name: 'organization reader',
      scopes: ['read'],
    });
    expect(orgKey.status).toBe(200);
    const asOrgKey = await api(orgKey.body.token, 'GET', `/api/discoveries/${discoveryId}`);
    expect(asOrgKey.status).toBe(200);
    expect(asOrgKey.body.discovery.access).toBe('owner');
  });

  it('protects the last owner while allowing participants to leave', async () => {
    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${discoveryId}/participants`, {
          userId: alice.id,
          role: 'participant',
        })
      ).status,
    ).toBe(409);
    expect(
      (await api(alice.token, 'DELETE', `/api/discoveries/${discoveryId}/participants/${alice.id}`))
        .status,
    ).toBe(409);
    expect(
      (
        await api(
          collaborator.token,
          'DELETE',
          `/api/discoveries/${discoveryId}/participants/${collaborator.id}`,
        )
      ).status,
    ).toBe(200);
    expect((await api(collaborator.token, 'GET', `/api/discoveries/${discoveryId}`)).status).toBe(
      404,
    );
  });

  it('graduates explicitly into a project while preserving provenance and immutability', async () => {
    const created = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
      title: 'Graduate me',
      summary: 'A proven exploration.',
    });
    expect(created.status).toBe(201);
    const id = created.body.discovery.id as string;
    await api(alice.token, 'PUT', `/api/discoveries/${id}/note`, {
      baseRevision: 0,
      body: '# Result\n\nThe experiment worked.',
    });
    await api(member.token, 'POST', `/api/discoveries/${id}/messages`, {
      body: 'This evidence should survive graduation.',
    });
    const proposal = await api(alice.token, 'POST', `/api/discoveries/${id}/experiment-proposals`, {
      title: 'Validate the result',
      hypothesis: 'The graduated implementation can reproduce it.',
      method: 'Repeat the smallest successful experiment.',
    });
    await api(
      alice.token,
      'POST',
      `/api/discovery-experiment-proposals/${proposal.body.proposal.id}/accept`,
      {
        resolution: 'This should become implementation work.',
      },
    );
    const target = await api(alice.token, 'POST', '/api/workspaces', {
      orgId: alice.orgId,
      name: 'graduated product',
      repoUrl: 'github.com/acme/graduated-product',
    });
    expect(target.status).toBe(201);
    expect(
      (
        await api(outsider.token, 'POST', `/api/discoveries/${id}/graduate`, {
          workspaceId: target.body.workspace.id,
        })
      ).status,
    ).toBe(404);
    const graduated = await api(alice.token, 'POST', `/api/discoveries/${id}/graduate`, {
      workspaceId: target.body.workspace.id,
    });
    expect(graduated.status).toBe(200);
    expect(graduated.body.discovery).toMatchObject({
      status: 'graduated',
      graduatedWorkspaceId: target.body.workspace.id,
      graduatedProjectId: graduated.body.project.id,
    });
    const home = await api(alice.token, 'GET', `/api/projects/${graduated.body.project.id}/home`);
    expect(home.status).toBe(200);
    expect(home.body.plan.body).toContain(`Source discovery: \`${id}\``);
    expect(home.body.plan.body).toContain('The experiment worked.');
    expect(
      home.body.messages.some(
        (m: { body: string }) => m.body === 'This evidence should survive graduation.',
      ),
    ).toBe(true);
    expect(home.body.tasks).toContainEqual(
      expect.objectContaining({ title: 'Validate the result', taskState: 'draft' }),
    );
    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${id}/graduate`, {
          workspaceId: target.body.workspace.id,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(alice.token, 'PUT', `/api/discoveries/${id}/note`, {
          baseRevision: 1,
          body: 'rewrite',
        })
      ).status,
    ).toBe(409);

    expect(
      (
        await api(alice.token, 'POST', `/api/discoveries/${id}/graduate`, {
          workspaceId: target.body.workspace.id,
          newWorkspace: { name: 'invalid both' },
        })
      ).status,
    ).toBe(400);

    const second = await api(alice.token, 'POST', `/api/orgs/${alice.orgId}/discoveries`, {
      title: 'Graduate into a new workspace',
    });
    const secondId = second.body.discovery.id as string;
    const fresh = await api(alice.token, 'POST', `/api/discoveries/${secondId}/graduate`, {
      newWorkspace: {
        name: 'new graduated repo',
        repoUrl: 'https://github.com/acme/new-graduated.git',
      },
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.project).toMatchObject({ isDefault: true, mode: 'implementation' });
    expect(fresh.body.discovery.status).toBe('graduated');
    const workspaces = await api(alice.token, 'GET', '/api/workspaces');
    expect(
      workspaces.body.workspaces.some(
        (workspace: { id: string; repoUrl: string | null }) =>
          workspace.id === fresh.body.discovery.graduatedWorkspaceId &&
          workspace.repoUrl === 'github.com/acme/new-graduated',
      ),
    ).toBe(true);
  });
});
