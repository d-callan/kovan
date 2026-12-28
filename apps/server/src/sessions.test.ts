import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { taskParticipants, taskDependencies, transcriptChunks, users } from './db/schema.js';
import { auth, connect, oauthLogin, startHarness, type Harness } from './test/harness.js';

let h: Harness;
type Person = { token: string; id: string };
let alice: Person;
let bob: Person;
let carol: Person;
let workspaceId: string;

type Msg = { type: string; [k: string]: unknown };

async function api(person: Person, method: string, url: string, payload?: object) {
  const res = await h.app.inject({
    method: method as 'GET',
    url,
    headers: auth(person.token),
    ...(payload ? { payload } : {}),
  });
  return {
    status: res.statusCode,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON in tests
    body: (res.body ? res.json() : {}) as Record<string, any>,
  };
}

beforeAll(async () => {
  h = await startHarness();
  const login = async (code: string, n: string) => {
    const r = await oauthLogin(h, 'github', code, { providerUserId: n, login: code, name: code });
    return { token: r.token, id: r.user.id };
  };
  alice = await login('alice', '1');
  bob = await login('bob', '2');
  carol = await login('carol', '3');
  const orgId = (await api(alice, 'GET', '/api/me')).body.orgs[0].id;
  workspaceId = (
    await api(alice, 'POST', '/api/workspaces', { orgId, name: 'lobby', repoUrl: null })
  ).body.workspace.id;
  await api(alice, 'POST', `/api/workspaces/${workspaceId}/invites`, {
    githubLogin: 'bob',
    role: 'editor',
  });
  await api(alice, 'POST', `/api/workspaces/${workspaceId}/invites`, {
    githubLogin: 'carol',
    role: 'viewer',
  });
});
afterAll(async () => {
  await h.close();
});

async function newTask(title = 'Fix the lobby join race') {
  const res = await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
    title,
    branch: 'kovan/lobby-race',
  });
  expect(res.status).toBe(200);
  return res.body.task as { id: string; [k: string]: unknown };
}

async function follow(person: Person, taskId: string) {
  const c = await connect(h, person.token);
  await c.waitFor((m) => m.type === 'welcome');
  c.send({ type: 'subscribe', workspaceId });
  c.send({ type: 'task.subscribe', taskId });
  const snapshot = await c.waitFor<Msg>((m) => m.type === 'task.snapshot');
  return { c, snapshot };
}

describe('sessions', () => {
  it('uses task vocabulary at the API boundary, without session compatibility aliases', async () => {
    const s = await newTask('Task vocabulary');
    const created = await api(alice, 'GET', `/api/tasks/${s.id}`);
    expect(created.body.task.id).toBe(s.id);
    expect(created.body.session).toBeUndefined();

    const list = await api(alice, 'GET', `/api/workspaces/${workspaceId}/tasks`);
    expect(list.body.tasks.some((x: { id: string }) => x.id === s.id)).toBe(true);
    expect(list.body.sessions).toBeUndefined();

    const home = await api(alice, 'GET', `/api/projects/${s.projectId}/home`);
    expect(home.body.tasks.some((x: { id: string }) => x.id === s.id)).toBe(true);
    expect(home.body.sessions).toBeUndefined();

    const oldPath = await api(alice, 'POST', `/api/workspaces/${workspaceId}/sessions`, {
      title: 'No alias',
      branch: 'kovan/no-alias',
    });
    expect(oldPath.status).toBe(404);
  });

  it('starts a session, and lets editors join and viewers only watch', async () => {
    const s = await newTask();
    expect(s).toMatchObject({ status: 'active', branch: 'kovan/lobby-race', participants: [] });

    const join = (p: Person, mode: 'join' | 'watch') =>
      api(p, 'POST', `/api/tasks/${s.id}/join`, { mode, harness: 'kovan', model: 'm' });
    expect((await join(alice, 'join')).status).toBe(200);
    expect((await join(bob, 'join')).status).toBe(200);
    expect((await join(carol, 'join')).status).toBe(403);
    const watched = await join(carol, 'watch');
    expect(watched.status).toBe(200);
    expect(
      watched.body.task.participants.map((p: { name: string; mode: string }) => [p.name, p.mode]),
    ).toEqual([
      ['alice', 'join'],
      ['bob', 'join'],
      ['carol', 'watch'],
    ]);

    const list = await api(carol, 'GET', `/api/workspaces/${workspaceId}/tasks`);
    expect(list.body.tasks.map((x: { id: string }) => x.id)).toContain(s.id);
  });

  it('turns away a join when every agent seat is taken', async () => {
    const s = await newTask('Full room');
    const fillers = await h.ctx.db
      .insert(users)
      .values(Array.from({ length: 20 }, (_, i) => ({ name: `filler${i}` })))
      .returning({ id: users.id });
    await h.ctx.db
      .insert(taskParticipants)
      .values(fillers.map((f) => ({ taskId: s.id, userId: f.id, mode: 'join' as const })));
    const res = await api(bob, 'POST', `/api/tasks/${s.id}/join`, { mode: 'join' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/full/);
    // Watching is always possible.
    expect((await api(bob, 'POST', `/api/tasks/${s.id}/join`, { mode: 'watch' })).status).toBe(200);
  });

  it('streams lanes live to everyone, redacts secrets, and catches up a reconnecting client', async () => {
    const s = await newTask('Live lanes');
    await api(alice, 'POST', `/api/tasks/${s.id}/join`, { mode: 'join' });
    await api(bob, 'POST', `/api/tasks/${s.id}/join`, { mode: 'join' });
    await api(carol, 'POST', `/api/tasks/${s.id}/join`, { mode: 'watch' });

    const a = await follow(alice, s.id);
    const b = await follow(bob, s.id);
    const c = await follow(carol, s.id);

    a.c.send({
      type: 'lane.events',
      taskId: s.id,
      events: [
        { type: 'user', text: 'Make the seat write compare-and-set', attachments: [], at: 1 },
        { type: 'turn_start', turnId: 't1', model: 'openai/gpt-5.6-luna' },
        { type: 'reasoning', text: 'The race is in ' },
        { type: 'reasoning', text: 'reserveSlot.' },
        { type: 'text', text: 'key is sk-or-v1-0123456789abcdef0123456789abcdef' },
      ],
    });
    const seen = await c.c.waitFor<Msg>(
      (m) => m.type === 'lane.events' && m['userId'] === alice.id,
    );
    const events = seen['events'] as Msg[];
    expect(events).toHaveLength(5);
    expect(events[4]!['text']).toBe('key is [redacted]');
    await b.c.waitFor((m) => m.type === 'lane.events');

    // The board hears that alice's lane is running.
    const running = await c.c.waitFor<Msg>(
      (m) =>
        m.type === 'task' &&
        (m['task'] as { running: { userId: string }[] }).running.some((r) => r.userId === alice.id),
    );
    expect(running).toBeTruthy();

    // Bob streams in his own lane at the same time.
    b.c.send({
      type: 'lane.events',
      taskId: s.id,
      events: [{ type: 'turn_start', turnId: 'b1', model: 'claude' }],
    });
    await c.c.waitFor((m) => m.type === 'lane.events' && m['userId'] === bob.id);

    // A client that reconnects mid-turn gets the half-finished output in its snapshot.
    const late = await follow(carol, s.id);
    const lanes = late.snapshot['lanes'] as { userId: string; events: Msg[] }[];
    const aliceLane = lanes.find((l) => l.userId === alice.id)!;
    expect(aliceLane.events.map((e) => e.type)).toEqual([
      'user',
      'turn_start',
      'reasoning',
      'reasoning',
      'text',
    ]);

    // After the turn ends it's stored (compacted, encrypted) and still comes back.
    a.c.send({
      type: 'lane.events',
      taskId: s.id,
      events: [
        { type: 'tool_start', id: 'x', name: 'edit_file', summary: 'Edited src/lobby.ts' },
        { type: 'turn_end', turnId: 't1', reason: 'done', cost: 0.0123 },
      ],
      touched: ['src/lobby.ts'],
    });
    await c.c.waitFor(
      (m) =>
        m.type === 'task' &&
        (m['task'] as { touchedFiles: string[] }).touchedFiles.includes('src/lobby.ts'),
    );
    const [chunk] = await h.ctx.db
      .select()
      .from(transcriptChunks)
      .where(eq(transcriptChunks.userId, alice.id));
    expect(chunk!.dataEnc).not.toContain('compare-and-set');
    const again = await follow(carol, s.id);
    const stored = (again.snapshot['lanes'] as { userId: string; events: Msg[] }[]).find(
      (l) => l.userId === alice.id,
    )!;
    expect(stored.events.map((e) => e.type)).toEqual([
      'user',
      'turn_start',
      'reasoning',
      'text',
      'tool_start',
      'turn_end',
    ]);
    expect(stored.events[2]!['text']).toBe('The race is in reserveSlot.');
    const view = (await api(carol, 'GET', `/api/tasks/${s.id}`)).body.task;
    expect(view.cost).toBeCloseTo(0.0123);
    expect(view.running).toEqual([{ userId: bob.id, model: 'claude' }]);

    // Watchers can't stream into a lane.
    c.c.send({ type: 'lane.events', taskId: s.id, events: [{ type: 'text', text: 'hi' }] });
    const refused = await c.c.waitFor<Msg>((m) => m.type === 'error');
    expect(refused['code']).toBe('forbidden');

    for (const x of [a, b, c, late, again]) x.c.close();
  });

  it('lets the agent’s person, owners and (when allowed) editors answer, first answer wins, on the owner machine', async () => {
    const s = await newTask('Approvals');
    await api(alice, 'POST', `/api/tasks/${s.id}/join`, { mode: 'join' });
    const a = await follow(alice, s.id);
    const b = await follow(bob, s.id);
    const c = await follow(carol, s.id);

    a.c.send({
      type: 'lane.events',
      taskId: s.id,
      events: [
        { type: 'turn_start', turnId: 't1', model: 'm' },
        {
          type: 'approval',
          request: {
            id: 'call_1',
            tool: 'run_shell',
            kind: 'command',
            title: 'Run this?',
            detail: 'pnpm test',
          },
        },
      ],
    });
    const pending = await b.c.waitFor<Msg>((m) => m.type === 'approval');
    expect(pending['approval']).toMatchObject({
      laneUserId: alice.id,
      requestId: 'call_1',
      detail: 'pnpm test',
      status: 'pending',
    });
    const alerts = await api(carol, 'GET', `/api/workspaces/${workspaceId}/approvals`);
    expect(alerts.body.approvals).toHaveLength(1);

    // A viewer can't answer.
    const answer = {
      type: 'approval.answer',
      taskId: s.id,
      laneUserId: alice.id,
      requestId: 'call_1',
    };
    c.c.send({ ...answer, approved: true });
    expect((await c.c.waitFor<Msg>((m) => m.type === 'error'))['code']).toBe('forbidden');

    // By default only alice and the owners answer for alice's agent: Bob (an editor) is told so.
    b.c.send({ ...answer, approved: true });
    const refused = await b.c.waitFor<Msg>((m) => m.type === 'error');
    expect(refused['code']).toBe('forbidden');
    expect(String(refused['message'])).toMatch(
      /only .+ and the (workspace|project)'s owners answer for/,
    );

    // The owner lets editors answer too: Bob (not even in the session) answers first.
    expect(
      (await api(alice, 'PATCH', `/api/workspaces/${workspaceId}`, { othersAgents: 'editors' }))
        .status,
    ).toBe(200);
    b.c.send({ ...answer, approved: true });
    const resolved = await a.c.waitFor<Msg>(
      (m) => m.type === 'approval' && (m['approval'] as { status: string }).status !== 'pending',
    );
    expect(resolved['approval']).toMatchObject({ status: 'approved', answeredBy: bob.id });
    // Everyone can see afterwards who let it run.
    let feed: { kind: string; text: string }[] = [];
    for (let tries = 0; tries < 20; tries++) {
      feed = (await api(alice, 'GET', `/api/tasks/${s.id}/activity`)).body.activity as {
        kind: string;
        text: string;
      }[];
      if (feed.some((x) => x.kind === 'approval_answered')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(feed.find((x) => x.kind === 'approval_answered')?.text).toBe(
      "bob approved alice's agent: Run this?",
    );

    // A second answer loses.
    a.c.send({ ...answer, approved: false });
    expect((await a.c.waitFor<Msg>((m) => m.type === 'error'))['code']).toBe('conflict');
    expect(
      (await api(carol, 'GET', `/api/workspaces/${workspaceId}/approvals`)).body.approvals,
    ).toEqual([]);

    await api(alice, 'PATCH', `/api/workspaces/${workspaceId}`, { othersAgents: 'owners' });
    for (const x of [a, b, c]) x.c.close();
  });

  it('applies a role change to the very next lane batch', async () => {
    const s = await newTask('Role drop');
    await api(bob, 'POST', `/api/tasks/${s.id}/join`, { mode: 'join' });
    const b = await follow(bob, s.id);
    await api(alice, 'PATCH', `/api/workspaces/${workspaceId}/members/${bob.id}`, {
      role: 'viewer',
    });
    b.c.send({ type: 'lane.events', taskId: s.id, events: [{ type: 'text', text: 'x' }] });
    expect((await b.c.waitFor<Msg>((m) => m.type === 'error'))['code']).toBe('forbidden');
    // Everyone sees it at once: his lane is watching now, not a lane that seems to work.
    const seen = (await api(alice, 'GET', `/api/tasks/${s.id}`)).body.task;
    expect(seen.participants.find((p: { userId: string }) => p.userId === bob.id)).toMatchObject({
      mode: 'watch',
    });
    await api(alice, 'PATCH', `/api/workspaces/${workspaceId}/members/${bob.id}`, {
      role: 'editor',
    });
    b.c.close();
  });

  it('takes someone removed from the workspace out of its live sessions', async () => {
    const s = await newTask('Removal');
    await api(carol, 'POST', `/api/tasks/${s.id}/join`, { mode: 'watch' });
    const before = (await api(alice, 'GET', `/api/tasks/${s.id}`)).body.task;
    expect(before.participants.map((p: { userId: string }) => p.userId)).toContain(carol.id);
    await api(alice, 'DELETE', `/api/workspaces/${workspaceId}/members/${carol.id}`);
    const after = (await api(alice, 'GET', `/api/tasks/${s.id}`)).body.task;
    expect(after.participants.map((p: { userId: string }) => p.userId)).not.toContain(carol.id);
    // Back in, for the tests after this one.
    await api(alice, 'POST', `/api/workspaces/${workspaceId}/invites`, {
      githubLogin: 'carol',
      role: 'viewer',
    });
  });

  it('tracks the durable task lifecycle separately from the execution room', async () => {
    const s = await newTask('Lifecycle');
    expect(s).toMatchObject({ status: 'active', taskState: 'active' });

    // Completion states require the execution room to close with its final diff first.
    expect(
      (await api(alice, 'PATCH', `/api/tasks/${s.id}/task-state`, { state: 'review' })).status,
    ).toBe(409);
    const ended = await api(alice, 'POST', `/api/tasks/${s.id}/end`, {});
    expect(ended.body.task).toMatchObject({ status: 'ended', taskState: 'review' });

    // Review is the honest holding state; reopening the durable task reopens its execution room.
    const reopened = await api(alice, 'PATCH', `/api/tasks/${s.id}/task-state`, {
      state: 'active',
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body.task).toMatchObject({ status: 'active', taskState: 'active' });
    expect(reopened.body.task.endedAt).toBeNull();
    const endedAgain = await api(alice, 'POST', `/api/tasks/${s.id}/end`, {});
    expect(endedAgain.body.task).toMatchObject({ status: 'ended', taskState: 'review' });

    // People close or reopen the durable task deliberately.
    expect(
      (await api(alice, 'PATCH', `/api/tasks/${s.id}/task-state`, { state: 'done' })).status,
    ).toBe(200);
    expect(
      (await api(alice, 'PATCH', `/api/tasks/${s.id}/task-state`, { state: 'archived' })).status,
    ).toBe(200);
    const history = await api(alice, 'GET', `/api/workspaces/${workspaceId}/tasks?status=ended`);
    expect(history.body.tasks.map((x: { id: string }) => x.id)).not.toContain(s.id);

    // Preparatory states can be created explicitly, but cannot skip the lifecycle.
    const draft = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'A draft task',
        branch: 'kovan/draft-task',
        taskState: 'draft',
      })
    ).body.task as { id: string; taskState: string };
    expect(draft.taskState).toBe('draft');
    expect(
      (await api(alice, 'PATCH', `/api/tasks/${draft.id}/task-state`, { state: 'done' })).status,
    ).toBe(409);
    // Preparatory work is not merely relabeled active: pickup/delegation starts execution,
    // and that execution is what activates the durable task.
    expect(
      (await api(alice, 'PATCH', `/api/tasks/${draft.id}/task-state`, { state: 'active' })).status,
    ).toBe(409);
    const ready = await api(alice, 'PATCH', `/api/tasks/${draft.id}/task-state`, {
      state: 'ready',
    });
    expect(ready.status).toBe(200);
    expect(ready.body.task.taskState).toBe('ready');
    expect(
      (await api(alice, 'GET', `/api/tasks/${draft.id}/activity`)).body.activity.some(
        (entry: { kind: string; text: string }) =>
          entry.kind === 'task_lifecycle_changed' &&
          entry.text === 'alice accepted the task proposal',
      ),
    ).toBe(true);

    const closedDraft = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'A closed draft task',
        branch: 'kovan/closed-draft-task',
        taskState: 'draft',
      })
    ).body.task as { id: string };
    await api(alice, 'POST', `/api/tasks/${closedDraft.id}/end`, {});
    const acceptedClosed = await api(alice, 'PATCH', `/api/tasks/${closedDraft.id}/task-state`, {
      state: 'ready',
    });
    expect(acceptedClosed.status).toBe(200);
    expect(acceptedClosed.body.task).toMatchObject({ taskState: 'ready', status: 'active' });
    expect(acceptedClosed.body.task.endedAt).toBeNull();

    const rejectedDraft = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'A rejected draft task',
        branch: 'kovan/rejected-draft-task',
        taskState: 'draft',
      })
    ).body.task as { id: string };
    const rejected = await api(alice, 'PATCH', `/api/tasks/${rejectedDraft.id}/task-state`, {
      state: 'archived',
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body.task).toMatchObject({ taskState: 'archived', status: 'ended' });
    expect(rejected.body.task.endedAt).toBeTruthy();
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${rejectedDraft.id}/join`, {
          mode: 'join',
          harness: 'kovan',
          model: 'm',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${rejectedDraft.id}/task-state`, {
          state: 'ready',
        })
      ).status,
    ).toBe(409);
    expect(
      (await api(alice, 'GET', `/api/tasks/${rejectedDraft.id}/activity`)).body.activity.some(
        (entry: { kind: string; text: string }) =>
          entry.kind === 'task_lifecycle_changed' &&
          entry.text === 'alice rejected the task proposal',
      ),
    ).toBe(true);

    // A ready task can be created without a lane or delegated machine: it waits in the project
    // until a person picks it up or a later orchestration surface dispatches it.
    const machineless = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'A ready task',
        branch: 'kovan/ready-task',
        taskState: 'ready',
      })
    ).body.task as {
      taskState: string;
      machine: unknown;
      machineRun: unknown;
      participants: unknown[];
    };
    expect(machineless).toMatchObject({ taskState: 'ready', machine: null, machineRun: null });
    expect(machineless.participants).toEqual([]);
  });

  it('reassigns owners after acceptance without changing execution', async () => {
    const s = await newTask('Owned task');

    // Viewers can watch the work but cannot decide who is accountable for it.
    expect(
      (
        await api(carol, 'PATCH', `/api/tasks/${s.id}/task-owner`, {
          ownerId: bob.id,
        })
      ).status,
    ).toBe(403);
    // The owner must be able to pick up work here; a viewer cannot be made accountable.
    const invalid = await api(alice, 'PATCH', `/api/tasks/${s.id}/task-owner`, {
      ownerId: carol.id,
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.message).toContain('can pick up work');

    const assigned = await api(alice, 'PATCH', `/api/tasks/${s.id}/task-owner`, {
      ownerId: bob.id,
    });
    expect(assigned.status).toBe(200);
    expect(assigned.body.task.owner).toMatchObject({ id: bob.id, name: 'bob' });
    // Accountability changed only: nobody joined a lane and no machine authority was created.
    expect(assigned.body.task.participants).toEqual([]);
    expect(assigned.body.task.machineRun).toBeNull();
    expect(
      (await api(alice, 'GET', `/api/tasks/${s.id}/activity`)).body.activity.some(
        (entry: { kind: string; text: string; detail: string | null }) =>
          entry.kind === 'task_owner_changed' &&
          entry.text === 'alice assigned the task to bob' &&
          entry.detail === 'unassigned → bob',
      ),
    ).toBe(true);

    const unassigned = await api(bob, 'PATCH', `/api/tasks/${s.id}/task-owner`, {
      ownerId: null,
    });
    expect(unassigned.status).toBe(200);
    expect(unassigned.body.task.owner).toBeNull();
    expect(
      (await api(alice, 'GET', `/api/tasks/${s.id}/activity`)).body.activity.some(
        (entry: { kind: string; text: string; detail: string | null }) =>
          entry.kind === 'task_owner_changed' &&
          entry.text === 'bob left the task unassigned' &&
          entry.detail === 'bob → unassigned',
      ),
    ).toBe(true);

    // Draft ownership remains part of the reviewable proposal; terminal work cannot be reassigned.
    const draft = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'Owner boundary draft',
        branch: null,
        taskState: 'draft',
      })
    ).body.task as { id: string };
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${draft.id}/task-owner`, {
          ownerId: bob.id,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${draft.id}/task-state`, {
          state: 'archived',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${draft.id}/task-owner`, {
          ownerId: bob.id,
        })
      ).status,
    ).toBe(409);
  });

  it('lets people edit draft proposals and reorder their dependencies safely', async () => {
    const makeDraft = async (title: string) => {
      const made = await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title,
        branch: null,
        taskState: 'draft',
      });
      expect(made.status).toBe(200);
      return made.body.task as { id: string; projectId: string };
    };
    const foundation = await makeDraft('Foundation proposal');
    const follower = await makeDraft('Follower proposal');

    const edited = await api(alice, 'PATCH', `/api/tasks/${follower.id}/task-draft`, {
      title: 'Follower proposal, revised',
      detail: 'Build only after the foundation.\nOPENAI_API_KEY=abcdef123456',
      dependsOn: [foundation.id],
      ownerId: alice.id,
    });
    expect(edited.status).toBe(200);
    expect(edited.body.task).toMatchObject({
      title: 'Follower proposal, revised',
      dependsOn: [foundation.id],
      taskState: 'draft',
      owner: { id: alice.id, name: 'alice' },
    });
    expect(edited.body.task.detail).toContain('OPENAI_API_KEY=[redacted]');
    expect(edited.body.task.detail).not.toContain('abcdef123456');
    expect(
      (await api(alice, 'GET', `/api/tasks/${follower.id}/activity`)).body.activity.some(
        (entry: { kind: string; text: string }) =>
          entry.kind === 'task_draft_edited' && entry.text === 'alice edited the task proposal',
      ),
    ).toBe(true);

    // The dependency now blocks pickup; removing it is the honest human reorder/edit path.
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${follower.id}/join`, {
          mode: 'join',
          harness: 'kovan',
          model: 'm',
        })
      ).status,
    ).toBe(409);
    const unblocked = await api(alice, 'PATCH', `/api/tasks/${follower.id}/task-draft`, {
      title: 'Follower proposal, revised',
      detail: 'Build only after the foundation.',
      dependsOn: [],
      ownerId: alice.id,
    });
    expect(unblocked.status).toBe(200);
    expect(unblocked.body.task.dependsOn).toEqual([]);
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${follower.id}/join`, {
          mode: 'join',
          harness: 'kovan',
          model: 'm',
        })
      ).status,
    ).toBe(200);

    // A viewer or non-person cannot be made accountable for work they cannot pick up.
    const dependent = await makeDraft('Ordering experiment');
    const invalidOwner = await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
      title: 'Ordering experiment',
      detail: '',
      dependsOn: [],
      ownerId: carol.id,
    });
    expect(invalidOwner.status).toBe(400);
    expect(invalidOwner.body.error.message).toContain('can pick up work');
    const [agentUser] = await h.ctx.db
      .insert(users)
      .values({ name: 'ownerbot', kind: 'agent' })
      .returning({ id: users.id });
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
          title: 'Ordering experiment',
          detail: '',
          dependsOn: [],
          ownerId: agentUser!.id,
        })
      ).status,
    ).toBe(400);

    // Invalid graphs are rejected rather than silently creating impossible ordering.
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
          title: 'Ordering experiment',
          detail: '',
          dependsOn: [dependent.id],
          ownerId: null,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
          title: 'Ordering experiment',
          detail: '',
          dependsOn: [foundation.id, foundation.id],
          ownerId: null,
        })
      ).status,
    ).toBe(400);
    // The edit is a whole-proposal replacement: omitted detail/dependencies cannot erase them.
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
          title: 'Ordering experiment',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
          title: 'Ordering experiment',
          detail: '',
          dependsOn: [foundation.id],
          ownerId: null,
        })
      ).status,
    ).toBe(200);
    const cycle = await api(alice, 'PATCH', `/api/tasks/${foundation.id}/task-draft`, {
      title: 'Foundation proposal',
      detail: '',
      dependsOn: [dependent.id],
      ownerId: null,
    });
    expect(cycle.status).toBe(400);
    expect(cycle.body.error.message).toContain('must not cycle');

    // Dependencies cannot cross project boundaries.
    const otherProject = await api(alice, 'POST', `/api/workspaces/${workspaceId}/projects`, {
      name: 'Other proposal project',
      summary: '',
    });
    expect(otherProject.status).toBe(201);
    const outside = (
      await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        projectId: otherProject.body.project.id,
        title: 'Outside project task',
        branch: null,
        taskState: 'draft',
      })
    ).body.task as { id: string };
    const crossProject = await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
      title: 'Ordering experiment',
      detail: '',
      dependsOn: [outside.id],
      ownerId: null,
    });
    expect(crossProject.status).toBe(400);
    expect(crossProject.body.error.message).toContain('another task in this project');

    // Viewers cannot revise proposals, and accepted work is no longer proposal text.
    expect(
      (
        await api(carol, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
          title: 'Viewer rewrite',
          detail: '',
          dependsOn: [],
          ownerId: null,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-state`, {
          state: 'ready',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(alice, 'PATCH', `/api/tasks/${dependent.id}/task-draft`, {
          title: 'Too late',
          detail: '',
          dependsOn: [],
          ownerId: null,
        })
      ).status,
    ).toBe(409);
  });

  it('merges draft proposals without losing scope or dependency ordering', async () => {
    const makeDraft = async (title: string) => {
      const made = await api(alice, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title,
        branch: null,
        taskState: 'draft',
      });
      expect(made.status).toBe(200);
      return made.body.task as { id: string; projectId: string };
    };
    const foundation = await makeDraft('Merge foundation');
    const secondFoundation = await makeDraft('Merge second foundation');
    const target = await makeDraft('Merge target');
    const source = await makeDraft('Merge source');
    const dependent = await makeDraft('Merge dependent');
    await h.ctx.db.insert(taskDependencies).values([
      { taskId: target.id, dependsOnTaskId: foundation.id },
      { taskId: target.id, dependsOnTaskId: source.id },
      { taskId: source.id, dependsOnTaskId: foundation.id },
      { taskId: source.id, dependsOnTaskId: secondFoundation.id },
      { taskId: dependent.id, dependsOnTaskId: source.id },
      { taskId: dependent.id, dependsOnTaskId: target.id },
    ]);

    const merged = await api(alice, 'POST', `/api/tasks/${target.id}/task-draft/merge`, {
      sourceIds: [source.id],
      title: 'Combined merge proposal',
      detail: 'Target scope.\n\nMerged source scope.\nOPENAI_API_KEY=abcdef123456',
      ownerId: bob.id,
    });
    expect(merged.status).toBe(200);
    expect(merged.body.task).toMatchObject({
      id: target.id,
      title: 'Combined merge proposal',
      taskState: 'draft',
      owner: { id: bob.id, name: 'bob' },
    });
    expect(new Set(merged.body.task.dependsOn)).toEqual(
      new Set([foundation.id, secondFoundation.id]),
    );
    expect(merged.body.task.detail).toContain('OPENAI_API_KEY=[redacted]');
    expect(merged.body.task.detail).not.toContain('abcdef123456');

    const absorbed = await api(alice, 'GET', `/api/tasks/${source.id}`);
    expect(absorbed.status).toBe(200);
    expect(absorbed.body.task).toMatchObject({ taskState: 'archived', status: 'ended' });
    const waiting = await api(alice, 'GET', `/api/tasks/${dependent.id}`);
    expect(waiting.body.task.dependsOn).toEqual([target.id]);
    const projectHome = await api(alice, 'GET', `/api/projects/${target.projectId}/home`);
    expect(projectHome.status).toBe(200);
    expect(projectHome.body.tasks.map((s: { id: string }) => s.id)).not.toContain(source.id);

    const targetActivity = (await api(alice, 'GET', `/api/tasks/${target.id}/activity`)).body
      .activity;
    expect(
      targetActivity.some(
        (entry: { kind: string; text: string; detail: string | null }) =>
          entry.kind === 'task_proposals_merged' &&
          entry.text === 'alice merged 1 task proposal into this one' &&
          entry.detail === '“Merge source”',
      ),
    ).toBe(true);
    const sourceActivity = (await api(alice, 'GET', `/api/tasks/${source.id}/activity`)).body
      .activity;
    expect(
      sourceActivity.some(
        (entry: { kind: string; text: string }) =>
          entry.kind === 'task_proposals_merged' &&
          entry.text === 'alice merged this task proposal into “Combined merge proposal”',
      ),
    ).toBe(true);

    // The merged drafts stay proposals: no lane, machine, or machine execution appears.
    expect(merged.body.task.participants).toEqual([]);
    expect(merged.body.task.machine).toBeNull();
    expect(merged.body.task.machineRun).toBeNull();

    // Collapsing ordering nodes must not hide a cycle the merge would create.
    const cycleTarget = await makeDraft('Cycle merge target');
    const cycleSource = await makeDraft('Cycle merge source');
    const between = await makeDraft('Cycle merge between');
    await h.ctx.db.insert(taskDependencies).values([
      { taskId: cycleTarget.id, dependsOnTaskId: between.id },
      { taskId: between.id, dependsOnTaskId: cycleSource.id },
    ]);
    const cycle = await api(alice, 'POST', `/api/tasks/${cycleTarget.id}/task-draft/merge`, {
      sourceIds: [cycleSource.id],
      title: 'Impossible merge',
      detail: '',
      ownerId: null,
    });
    expect(cycle.status).toBe(400);
    expect(cycle.body.error.message).toContain('dependency cycle');

    // Merging is proposal review, not a way to rewrite accepted work or for viewers to edit.
    expect(
      (
        await api(carol, 'POST', `/api/tasks/${dependent.id}/task-draft/merge`, {
          sourceIds: [cycleTarget.id],
          title: 'Viewer merge',
          detail: '',
          ownerId: null,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${dependent.id}/task-draft/merge`, {
          sourceIds: [dependent.id],
          title: 'Self merge',
          detail: '',
          ownerId: null,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${dependent.id}/task-draft/merge`, {
          sourceIds: [cycleSource.id, cycleSource.id],
          title: 'Duplicate merge',
          detail: '',
          ownerId: null,
        })
      ).status,
    ).toBe(400);
    await api(alice, 'PATCH', `/api/tasks/${cycleTarget.id}/task-state`, { state: 'ready' });
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${dependent.id}/task-draft/merge`, {
          sourceIds: [cycleTarget.id],
          title: 'Accepted source merge',
          detail: '',
          ownerId: null,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(alice, 'POST', `/api/tasks/${cycleTarget.id}/task-draft/merge`, {
          sourceIds: [cycleSource.id],
          title: 'Too late',
          detail: '',
          ownerId: null,
        })
      ).status,
    ).toBe(409);
  });

  it('deletes an ended session for good, for an owner or the person who started it', async () => {
    const s = await newTask('Gone');
    // A running session is ended first.
    expect((await api(alice, 'DELETE', `/api/tasks/${s.id}`)).status).toBe(409);
    await api(alice, 'POST', `/api/tasks/${s.id}/end`, {});
    // A viewer, and an editor who did not start it, may not.
    expect((await api(carol, 'DELETE', `/api/tasks/${s.id}`)).status).toBe(403);
    expect((await api(bob, 'DELETE', `/api/tasks/${s.id}`)).status).toBe(403);
    expect((await api(alice, 'DELETE', `/api/tasks/${s.id}`)).status).toBe(204);
    const history = await api(alice, 'GET', `/api/workspaces/${workspaceId}/tasks?status=ended`);
    expect(history.body.tasks.map((x: { id: string }) => x.id)).not.toContain(s.id);
    expect((await api(alice, 'GET', `/api/tasks/${s.id}`)).status).toBe(404);
    // Whoever started a session may delete it, whatever their role.
    const mine = (
      await api(bob, 'POST', `/api/workspaces/${workspaceId}/tasks`, {
        title: 'Mine',
        branch: 'kovan/mine',
      })
    ).body.task as { id: string };
    await api(bob, 'POST', `/api/tasks/${mine.id}/end`, {});
    expect((await api(bob, 'DELETE', `/api/tasks/${mine.id}`)).status).toBe(204);
  });

  it('ends a session into history with its transcript and final diff', async () => {
    const s = await newTask('Ends');
    await api(alice, 'POST', `/api/tasks/${s.id}/join`, { mode: 'join' });
    const a = await follow(alice, s.id);
    a.c.send({
      type: 'lane.events',
      taskId: s.id,
      events: [
        { type: 'turn_start', turnId: 't', model: 'm' },
        { type: 'text', text: 'done' },
      ],
    });
    await a.c.waitFor((m) => m.type === 'lane.events');
    const ended = await api(bob, 'POST', `/api/tasks/${s.id}/end`, {
      diff: 'diff --git a/x b/x\n+TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n',
    });
    expect(ended.body.task).toMatchObject({ status: 'ended', running: [] });

    const history = await api(carol, 'GET', `/api/workspaces/${workspaceId}/tasks?status=ended`);
    expect(history.body.tasks.map((x: { id: string }) => x.id)).toContain(s.id);
    const transcript = await api(carol, 'GET', `/api/tasks/${s.id}/transcript`);
    expect(transcript.body.lanes[0].events.map((e: Msg) => e.type)).toEqual(['turn_start', 'text']);
    const diff = await api(carol, 'GET', `/api/tasks/${s.id}/diff`);
    expect(diff.body.diff).toContain('TOKEN=[redacted]');

    a.c.send({ type: 'lane.events', taskId: s.id, events: [{ type: 'text', text: 'late' }] });
    expect((await a.c.waitFor<Msg>((m) => m.type === 'error'))['code']).toBe('conflict');
    a.c.close();
  });

  it("keeps each machine's live view of the changes until the session ends", async () => {
    const s = await newTask('Live changes');
    const c = await follow(carol, s.id);
    const big = `diff --git a/big b/big\n${'+x\n'.repeat(130_000)}`;
    const put = (p: Person, diff: string | null) =>
      api(p, 'PUT', `/api/tasks/${s.id}/changes`, { diff, commit: 'abc123' });
    // Viewers read, they don't send; editors send even large diffs.
    expect((await put(carol, 'diff --git a/x b/x\n')).status).toBe(403);
    expect((await put(alice, big)).status).toBe(200);
    const heard = await c.c.waitFor<Msg>((m) => m.type === 'task.changes');
    expect(heard).toMatchObject({ taskId: s.id, userId: alice.id });
    expect(
      (await put(bob, 'diff --git a/y b/y\n+KEY=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n'))
        .status,
    ).toBe(200);

    const read = await api(carol, 'GET', `/api/tasks/${s.id}/changes`);
    expect(read.body.changes.map((x: Msg) => x['userName'])).toEqual(['bob', 'alice']);
    expect(read.body.changes[0]).toMatchObject({ userId: bob.id, commit: 'abc123' });
    expect(read.body.changes[0].diff).toContain('KEY=[redacted]');
    expect(read.body.changes[1].diff.length).toBe(big.length);
    // A clean checkout says so; the next view replaces the last one.
    await put(bob, null);
    const again = await api(carol, 'GET', `/api/tasks/${s.id}/changes`);
    expect(again.body.changes[0]).toMatchObject({ userId: bob.id, diff: null });

    await api(alice, 'POST', `/api/tasks/${s.id}/end`, { diff: big });
    expect((await api(carol, 'GET', `/api/tasks/${s.id}/changes`)).body.changes).toEqual([]);
    expect((await api(carol, 'GET', `/api/tasks/${s.id}/diff`)).body.diff.length).toBe(big.length);
    expect((await put(alice, 'diff --git a/z b/z\n')).status).toBe(409);
    c.c.close();
  });

  it('deletes transcripts past the org retention', async () => {
    const before = await h.ctx.db.select({ n: sql<number>`count(*)::int` }).from(transcriptChunks);
    expect(before[0]!.n).toBeGreaterThan(0);
    await h.ctx.db.execute(
      sql`update transcript_chunks set created_at = now() - interval '91 days'`,
    );
    await h.ctx.sessions.sweepRetention();
    const after = await h.ctx.db.select({ n: sql<number>`count(*)::int` }).from(transcriptChunks);
    expect(after[0]!.n).toBe(0);
  });

  it('drops an ended session’s final diff past the org retention, and keeps a recent one', async () => {
    const old = await newTask('Old work');
    const recent = await newTask('Recent work');
    await h.ctx.db.execute(
      sql`update tasks set status = 'ended', final_diff_enc = 'x', ended_at = now() - interval '91 days' where id = ${old.id}`,
    );
    await h.ctx.db.execute(
      sql`update tasks set status = 'ended', final_diff_enc = 'y', ended_at = now() - interval '1 day' where id = ${recent.id}`,
    );
    await h.ctx.sessions.sweepRetention();
    const rows = (await h.ctx.db.execute(
      sql`select id, final_diff_enc from tasks where id in (${old.id}, ${recent.id})`,
    )) as unknown as { id: string; final_diff_enc: string | null }[];
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.final_diff_enc]));
    expect(byId[old.id]).toBeNull();
    expect(byId[recent.id]).toBe('y');
  });

  it("doesn't show sessions to people outside the workspace", async () => {
    const s = await newTask('Private');
    const dave = await oauthLogin(h, 'github', 'dave', { providerUserId: '4', login: 'dave' });
    const d = { token: dave.token, id: dave.user.id };
    expect((await api(d, 'GET', `/api/tasks/${s.id}`)).status).toBe(404);
    expect((await api(d, 'GET', `/api/workspaces/${workspaceId}/tasks`)).status).toBe(404);
  });
});
