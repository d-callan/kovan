import { t } from '../i18n';
import {
  can,
  MAX_TASK_AGENTS,
  type LaneEvent,
  type ServerMessage,
  type Task,
  type TaskApproval,
  type TaskLifecycleState,
  type Workspace,
} from '@kovan/shared';
import type { HttpMethod } from '../../../shared/api';
import { HARNESS_NAMES, type AgentOption, type Harness } from '../../../shared/agent';
import {
  activeTeamWorkspace,
  getState,
  notify,
  reportError,
  setState,
  showView,
  toast,
  useStore,
  type Room,
} from '../store';
import { sendPrompt } from './agent';
import { api } from './api';
import { completeStep } from './onboarding';
import { loadPlan } from './collab';
import { loadAiAgents } from './agents';
import { loadActivity } from './flow';
import { openTeamWorkspace, reloadMembers } from './team';
import { loadProjects, openProject } from './projects';
import { attachSync, loadSubagents } from './sync';
import { openWorkspace } from './workspace';

function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  return (
    body === undefined
      ? api.invoke('brain:request', method, path)
      : api.invoke('brain:request', method, path, body)
  ) as Promise<T>;
}

const me = () => getState().user?.id ?? null;
const workspaceOf = (id: string): Workspace | undefined =>
  getState().teamWorkspaces.find((w) => w.id === id);

export function nameOf(session: Task | null, userId: string): string {
  return session?.participants.find((p) => p.userId === userId)?.name ?? 'Someone';
}

/** Tells the person, only when they're looking elsewhere (the OS decides how). */
function backgroundNotify(title: string, body: string): void {
  void api.invoke('app:notify', title, body);
}

/** Asks the owning machine connector to retry assigned instructions after failure or a stall. */
export async function retryMachineRun(taskId: string): Promise<void> {
  try {
    await request('POST', `/api/tasks/${taskId}/machine-retry`);
    toast('Asked the machine connector to retry.');
  } catch (error) {
    reportError(error);
  }
}

/** Moves stalled or failed assigned work to another of the owner's machines. */
export async function reassignMachineRun(taskId: string, machineId: string): Promise<void> {
  try {
    await request('POST', `/api/tasks/${taskId}/machine-reassign`, { machine: machineId });
    toast('Moved the work to its new machine.');
  } catch (error) {
    reportError(error);
  }
}

export interface MachineDelegationInput {
  machine: string;
  instructions: string;
  machineHarness?: string | null;
  machineModel?: string | null;
  overrideDependencies?: boolean;
}

/** Activates a machineless draft/ready task by sending its first instructions to a machine. */
export async function delegateMachineRun(
  taskId: string,
  input: MachineDelegationInput,
): Promise<boolean> {
  try {
    await request('POST', `/api/tasks/${taskId}/machine-delegate`, {
      machine: input.machine,
      instructions: input.instructions,
      machineHarness: input.machineHarness ?? null,
      machineModel: input.machineModel ?? null,
      overrideDependencies: input.overrideDependencies ?? false,
    });
    toast('Sent the task to its machine.');
    return true;
  } catch (error) {
    reportError(error);
    return false;
  }
}

/** Asks the owning machine connector to stop assigned work. */
export async function cancelMachineRun(taskId: string): Promise<void> {
  try {
    await request('POST', `/api/tasks/${taskId}/machine-cancel`);
    toast('Asked the machine connector to cancel the run.');
  } catch (error) {
    reportError(error);
  }
}

// ---------- loading ----------

export function initSessions(): void {
  api.on('brain:message', handleMessage);
  let loadedFor = '';
  // Whenever the set of shared workspaces (or the connection) changes, reload the board.
  const reload = (s: ReturnType<typeof getState>) => {
    const key = s.signedIn ? `${s.connection}|${s.teamWorkspaces.map((w) => w.id).join(',')}` : '';
    if (key === loadedFor) return;
    loadedFor = key;
    void loadSessions();
  };
  reload(getState());
  useStore.subscribe(reload);
  useStore.subscribe(followForEditor);
}

/**
 * While a workspace is open, follow its live sessions this person is in, so teammates'
 * agents show in the editor (carets, typing) even with the room closed.
 */
const editorFollows = new Set<string>();
function followForEditor(s: ReturnType<typeof getState>): void {
  const ws = activeTeamWorkspace(s);
  const me = s.user?.id;
  const want = new Set(
    ws && me && s.connection === 'online'
      ? (s.sessions[ws.id] ?? [])
          .filter((x) => x.status === 'active' && x.participants.some((p) => p.userId === me))
          .map((x) => x.id)
      : [],
  );
  for (const id of want)
    if (!editorFollows.has(id)) {
      editorFollows.add(id);
      void api.invoke('task:follow', id);
    }
  for (const id of [...editorFollows])
    if (!want.has(id)) {
      editorFollows.delete(id);
      void api.invoke('task:unfollow', id);
    }
}

export async function loadSessions(): Promise<void> {
  const s = getState();
  if (!s.signedIn) {
    setState({ sessions: {}, approvals: [], history: {} });
    return;
  }
  const sessions: Record<string, Task[]> = {};
  const approvals: TaskApproval[] = [];
  await Promise.all(
    s.teamWorkspaces.map(async (w) => {
      try {
        sessions[w.id] = (
          await request<{ tasks: Task[] }>('GET', `/api/workspaces/${w.id}/tasks`)
        ).tasks;
        approvals.push(
          ...(
            await request<{ approvals: TaskApproval[] }>('GET', `/api/workspaces/${w.id}/approvals`)
          ).approvals,
        );
      } catch {
        // Offline: keep what the board last showed (fail open). Lost access is announced
        // separately and reloads the team.
        const known = getState().sessions[w.id];
        if (known) sessions[w.id] = known;
        approvals.push(
          ...getState().approvals.filter((a) => known?.some((x) => x.id === a.taskId)),
        );
      }
    }),
  );
  setState({ sessions, approvals });
  void loadProjects();
}

export async function loadHistory(): Promise<void> {
  const history: Record<string, Task[]> = {};
  await Promise.all(
    getState().teamWorkspaces.map(async (w) => {
      try {
        history[w.id] = (
          await request<{ tasks: Task[] }>('GET', `/api/workspaces/${w.id}/tasks?status=ended`)
        ).tasks;
      } catch {
        // Leave it out.
      }
    }),
  );
  setState({ history });
}

// ---------- realtime ----------

function upsert(list: Task[] | undefined, session: Task): Task[] {
  const rest = (list ?? []).filter((x) => x.id !== session.id);
  return session.status === 'active' ? [session, ...rest] : rest;
}

function patchRoom(patch: Partial<Room> | ((room: Room) => Partial<Room>)): void {
  const room = getState().room;
  if (!room) return;
  setState({ room: { ...room, ...(typeof patch === 'function' ? patch(room) : patch) } });
}

/** A deleted session leaves every list, and the room if it was open. */
function dropSession(workspaceId: string, taskId: string): void {
  setState((s) => ({
    sessions: {
      ...s.sessions,
      [workspaceId]: (s.sessions[workspaceId] ?? []).filter((x) => x.id !== taskId),
    },
    history: s.history[workspaceId]
      ? { ...s.history, [workspaceId]: s.history[workspaceId]!.filter((x) => x.id !== taskId) }
      : s.history,
    approvals: s.approvals.filter((a) => a.taskId !== taskId),
    ...(s.room?.taskId === taskId ? { room: null, view: 'tasks' as const } : {}),
  }));
}

/** Deletes an ended session for good: its transcript, plan, comments and changes. */
export async function deleteSession(session: Task): Promise<void> {
  try {
    await request('DELETE', `/api/tasks/${session.id}`);
    dropSession(session.workspaceId, session.id);
    toast(t('Task deleted.'));
  } catch (error) {
    reportError(error);
  }
}

function handleMessage(message: ServerMessage): void {
  switch (message.type) {
    case 'task': {
      const session = message.task;
      const before = getState().sessions[session.workspaceId]?.find((x) => x.id === session.id);
      noticeChanges(before, session);
      setState((s) => ({
        sessions: {
          ...s.sessions,
          [session.workspaceId]: upsert(s.sessions[session.workspaceId], session),
        },
        ...(session.status === 'ended' && s.history[session.workspaceId]
          ? {
              history: {
                ...s.history,
                [session.workspaceId]: [
                  session,
                  ...s.history[session.workspaceId]!.filter((x) => x.id !== session.id),
                ],
              },
            }
          : {}),
      }));
      if (getState().room?.taskId === session.id) patchRoom({ session });
      return;
    }
    case 'task.deleted':
      dropSession(message.workspaceId, message.taskId);
      return;
    case 'approval': {
      const a = message.approval;
      const key = (x: TaskApproval) => `${x.taskId}:${x.laneUserId}:${x.requestId}`;
      setState((s) => ({
        approvals:
          a.status === 'pending'
            ? [...s.approvals.filter((x) => key(x) !== key(a)), a]
            : s.approvals.filter((x) => key(x) !== key(a)),
      }));
      const ws = Object.values(getState().sessions)
        .flat()
        .find((x) => x.id === a.taskId);
      const role = ws ? workspaceOf(ws.workspaceId)?.role : undefined;
      if (a.status === 'pending' && a.laneUserId !== me() && role && can(role, 'approval.answer'))
        backgroundNotify(
          `${nameOf(ws ?? null, a.laneUserId)}'s agent needs approval`,
          `${a.title} ${a.detail.split('\n')[0]!.slice(0, 100)}`,
        );
      return;
    }
    case 'task.snapshot': {
      if (getState().room?.taskId !== message.task.id) return;
      const lanes: Record<string, LaneEvent[]> = {};
      for (const lane of message.lanes) lanes[lane.userId] = lane.events;
      patchRoom({ session: message.task, lanes });
      return;
    }
    case 'lane.events': {
      if (getState().room?.taskId !== message.taskId) return;
      const kept = message.events.filter((e) => e.type !== 'tool_progress');
      if (kept.length === 0) return;
      patchRoom((room) => ({
        lanes: {
          ...room.lanes,
          [message.userId]: [...(room.lanes[message.userId] ?? []), ...kept],
        },
      }));
      return;
    }
    default:
      return;
  }
}

/** "Bob's agent finished" for sessions this person is in, while they look elsewhere. */
function noticeChanges(before: Task | undefined, after: Task): void {
  const self = me();
  if (!before || !self || !after.participants.some((p) => p.userId === self)) return;
  for (const p of after.participants) {
    if (p.userId === self) continue;
    const was = before.participants.find((x) => x.userId === p.userId)?.state;
    if (was && was !== 'idle' && p.state === 'idle')
      backgroundNotify(`${p.name}'s agent finished`, after.title);
  }
}

// ---------- the room ----------

let followed: string | null = null;

export async function openSession(taskId: string): Promise<void> {
  const known = Object.values({ ...getState().sessions, ...getState().history })
    .flat()
    .find((x) => x.id === taskId);
  if (followed && followed !== taskId) void api.invoke('task:unfollow', followed);
  setState({
    room: {
      taskId,
      session: known ?? null,
      lanes: {},
      blocker: null,
      joining: false,
      diff: null,
    },
  });
  showView('session');
  try {
    const session = known ?? (await request<{ task: Task }>('GET', `/api/tasks/${taskId}`)).task;
    patchRoom({ session });
    if (session.status === 'ended') {
      void loadPlan(taskId);
      // History: the stored transcript and the final diff, no live stream.
      followed = null;
      const [{ lanes }, { diff }] = await Promise.all([
        request<{ lanes: { userId: string; events: LaneEvent[] }[] }>(
          'GET',
          `/api/tasks/${taskId}/transcript`,
        ),
        request<{ diff: string | null }>('GET', `/api/tasks/${taskId}/diff`),
      ]);
      patchRoom({ lanes: Object.fromEntries(lanes.map((l) => [l.userId, l.events])), diff });
      return;
    }
    void loadPlan(taskId);
    void loadActivity(taskId);
    void loadSubagents(taskId);
    void loadAiAgents(session.workspaceId);
    void reloadMembers(session.workspaceId);
    // The room starts empty each time it opens, so the server sends it everything again (a
    // follow kept from before would bring only what comes next, leaving earlier lanes blank).
    if (followed === taskId) await api.invoke('task:unfollow', taskId);
    followed = taskId;
    await api.invoke('task:follow', taskId);
    await attachLane(session);
  } catch (error) {
    reportError(error);
  }
}

export function closeSession(): void {
  if (followed) void api.invoke('task:unfollow', followed);
  followed = null;
  setState({ room: null });
}

const checkoutInput = (session: Task) => ({
  id: session.id,
  workspaceId: session.workspaceId,
  title: session.title,
  branch: session.branch,
});

/** The session's checkout on this machine (the main one, or its own worktree), if it has one. */
export async function sessionCheckout(session: Task): Promise<string | null> {
  return api.invoke('task:checkoutOf', checkoutInput(session)).catch(() => null);
}

/** Opens the session's checkout in this window, making its worktree when needed. */
export async function openSessionCheckout(session: Task): Promise<boolean> {
  const { root, created } = await api.invoke('task:checkout', checkoutInput(session));
  if (getState().workspace?.root !== root) await openWorkspace(root);
  if (getState().workspace?.root !== root) return false; // they kept their unsaved work
  if (created)
    toast(`"${session.title}" has its own worktree, so your main checkout stays as it is.`);
  return true;
}

/** When this person has a lane here and its checkout is open, show their own conversation. */
async function attachLane(session: Task, agent?: AgentOption): Promise<void> {
  const self = me();
  const mine = session.participants.find((p) => p.userId === self && p.mode === 'join');
  if (!mine) return;
  const root = await sessionCheckout(session);
  if (!root || getState().workspace?.root !== root) return;
  const laneAgent =
    agent ??
    (mine.harness
      ? {
          harness: mine.harness as Harness,
          model: mine.model ?? 'default',
        }
      : null);
  if (!laneAgent) return;
  const conversation = await api.invoke(
    'task:lane',
    {
      id: session.id,
      workspaceId: session.workspaceId,
      title: session.title,
    },
    laneAgent,
  );
  setState({ conversation });
  await attachSync(session);
}

/** The first reason this person can't take a lane here, from what the app already knows. */
function localBlocker(session: Task): string | null {
  const s = getState();
  if (!s.signedIn) return 'Sign in to join shared tasks.';
  if (s.connection !== 'online') return "You're offline; joining needs the Kovan server.";
  const role = workspaceOf(session.workspaceId)?.role;
  if (!role || !can(role, 'task.join'))
    return `Your role (${role ?? 'none'}) can watch this task but not run an agent in it. An owner can make you an editor.`;
  const seats = session.participants.filter((p) => p.mode === 'join' && p.userId !== me()).length;
  if (seats >= MAX_TASK_AGENTS)
    return `This task is full: ${MAX_TASK_AGENTS} agents are already working in it. You can watch.`;
  if (session.status !== 'active') return 'This task is no longer running.';
  return null;
}

/** Takes a lane: background checks first, then one clear reason if something is in the way. */
export async function joinSession(
  session: Task,
  agent: AgentOption,
  firstInstruction = '',
  overrideDependencies = false,
): Promise<boolean> {
  const local = localBlocker(session);
  if (local) {
    patchRoom({ blocker: { ok: false, reason: local, fix: null } });
    return false;
  }
  patchRoom({ joining: true, blocker: null });
  try {
    const bound = getState().bindings[session.workspaceId];
    if (bound) {
      // Its own worktree unless the main checkout is on the session's branch already.
      const opened = await openSessionCheckout(session);
      showView('session');
      if (!opened) return false;
    }
    const check = await api.invoke('task:precheck', {
      taskId: session.id,
      workspaceId: session.workspaceId,
      branch: session.branch,
      agent,
    });
    if (!check.ok) {
      patchRoom({ blocker: check });
      return false;
    }
    const { task: joined } = await request<{ task: Task }>(
      'POST',
      `/api/tasks/${session.id}/join`,
      {
        mode: 'join',
        harness: agent.harness,
        model: agent.model,
        overrideDependencies,
      },
    );
    patchRoom({ session: joined });
    await attachLane(joined, agent);
    // Creating-and-starting or picking up an unstarted task is the explicit execution
    // decision. Its detail is the first instruction, exactly as machine delegation uses it;
    // an already-used lane never receives it again when the person rejoins.
    const detail =
      firstInstruction.trim() ||
      (joined.taskState === 'draft' || joined.taskState === 'ready' ? joined.detail.trim() : '');
    if (detail) {
      const conversation = getState().conversation;
      if (conversation?.session?.id === joined.id && conversation.events.length === 0)
        await sendPrompt(detail, []);
    }
    return true;
  } catch (error) {
    reportError(error);
    return false;
  } finally {
    patchRoom({ joining: false });
  }
}

/** Runs the fix a join blocker offers, then tries again. */
export async function fixBlocker(session: Task, agent: AgentOption): Promise<void> {
  const blocker = getState().room?.blocker;
  if (!blocker) return;
  try {
    if (blocker.fix === 'watch') {
      patchRoom({ blocker: null });
      await watchSession(session);
      return;
    }
    if (blocker.fix === 'branch' || blocker.fix === 'checkout') {
      await openSessionCheckout(session);
      showView('session');
    } else if (blocker.fix === 'setup') {
      const ws = workspaceOf(session.workspaceId);
      if (ws) await openTeamWorkspace(ws);
      if (getState().view === 'setup') return;
      showView('session');
    } else if (blocker.fix === 'provider') {
      setState({ settingsSection: blocker.section ?? 'providers' });
      showView('settings');
      return;
    }
  } catch (error) {
    reportError(error);
    return;
  }
  await joinSession(session, agent);
}

export async function watchSession(session: Task): Promise<void> {
  try {
    const { task: watched } = await request<{ task: Task }>(
      'POST',
      `/api/tasks/${session.id}/join`,
      { mode: 'watch' },
    );
    patchRoom({ session: watched });
  } catch (error) {
    reportError(error);
  }
}

export async function leaveSession(session: Task): Promise<void> {
  const lane = getState().conversation;
  if (lane?.session?.id === session.id && lane.running) await api.invoke('agent:stop', lane.id);
  try {
    const { task: left } = await request<{ task: Task }>('POST', `/api/tasks/${session.id}/leave`);
    patchRoom({ session: left });
    if (lane?.session?.id === session.id) setState({ conversation: null });
  } catch (error) {
    reportError(error);
  }
}

export async function endSession(session: Task): Promise<void> {
  const others = session.participants.filter((p) => p.mode === 'join' && p.userId !== me()).length;
  if (
    !confirm(
      `End execution of "${session.title}" for everyone?${others ? ` The agents of ${others} other ${others === 1 ? 'person' : 'people'} in it stop too.` : ''} The task moves to review with its transcript. Its final changes are taken from this computer's copy of the branch, so work a teammate hasn't synced yet isn't in them.`,
    )
  )
    return;
  try {
    const lane = getState().conversation;
    if (lane?.session?.id === session.id && lane.running) await api.invoke('agent:stop', lane.id);
    // The final diff comes from this machine's checkout of the session branch.
    const ws = workspaceOf(session.workspaceId);
    const root = await sessionCheckout(session);
    const local =
      ws && root && getState().workspace?.root === root
        ? await api.invoke('task:finalDiff', ws.defaultBranch).catch(() => null)
        : null;
    const { task: ended } = await request<{ task: Task }>('POST', `/api/tasks/${session.id}/end`, {
      diff: local,
    });
    if (followed === ended.id) {
      void api.invoke('task:unfollow', ended.id);
      followed = null;
    }
    patchRoom({ session: ended, diff: local });
    toast('Execution ended. The task is ready for review.');
  } catch (error) {
    reportError(error);
  }
}

export interface NewSessionInput {
  workspace: Workspace;
  title: string;
  /** The durable brief for pickup or delegation; empty means the title is all there is. */
  detail?: string;
  /** null: work on the branch checked out now. */
  newBranch: string | null;
  /** Take the first lane with your own agent (the default). Off: you watch, others do the work. */
  join?: boolean;
  /** The explicit host-scoped agent configuration the first lane uses. */
  agent?: AgentOption;
  /** The project this task belongs to, when one is chosen. */
  projectId?: string | null;
  /** Active starts work now; ready is a specified machineless task waiting to be picked up. */
  taskState?: Extract<TaskLifecycleState, 'active' | 'ready'>;
}

/** Starts a session in a shared workspace and takes the first lane in it. */
export async function startSession(input: NewSessionInput): Promise<boolean> {
  const s = getState();
  const bound = s.bindings[input.workspace.id];
  if (!bound) {
    toast(`Set up ${input.workspace.name} on this machine first.`, 'error');
    await openTeamWorkspace(input.workspace);
    return false;
  }
  try {
    // A new branch gets its own worktree when the session is joined; the main checkout's own
    // branch is used as it is.
    let branch = input.newBranch;
    if (!branch) {
      if (s.workspace?.root !== bound) await openTeamWorkspace(input.workspace);
      branch = await api.invoke('task:currentBranch');
    }
    const { task: session } = await request<{ task: Task }>(
      'POST',
      `/api/workspaces/${input.workspace.id}/tasks`,
      {
        title: input.title,
        ...(input.detail ? { detail: input.detail } : {}),
        branch,
        projectId: input.projectId ?? null,
        taskState: input.taskState ?? 'active',
      },
    );
    completeStep('first-task');
    if ((input.taskState ?? 'active') === 'ready' && session.projectId) {
      await openProject(session.projectId);
    } else {
      await openSession(session.id);
    }
    if (input.join !== false && input.agent) await joinSession(session, input.agent, input.detail);
    return true;
  } catch (error) {
    reportError(error);
    return false;
  }
}

/**
 * Answers an approval card in any lane. Your own lane's goes through your agent (and the Brain);
 * a teammate's goes to the Brain, which tells their machine. First answer wins.
 */
export async function answerTeamApproval(
  taskId: string,
  laneUserId: string,
  requestId: string,
  approved: boolean,
): Promise<void> {
  const lane = getState().conversation;
  try {
    if (laneUserId === me() && lane?.session?.id === taskId) {
      await api.invoke('agent:approve', lane.id, requestId, approved);
      return;
    }
    await request('POST', `/api/tasks/${taskId}/approvals`, {
      laneUserId,
      requestId,
      approved,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already answered/i.test(message)) toast('Someone already answered this one.');
    else reportError(error);
  }
}

/** "claude · codex": who runs the agents in a session. */
export function harnessLine(session: Task): string {
  const names = new Set(
    session.participants
      .filter((p) => p.mode === 'join' && p.harness)
      .map((p) => HARNESS_NAMES[p.harness as Harness] ?? p.harness!),
  );
  return [...names].join(' · ');
}

export function sessionState(
  session: Task,
): 'running' | 'waiting' | 'awaiting' | 'review' | 'idle' | 'ended' | 'draft' | 'ready' | 'done' {
  // Objective completion outranks what happens to be running in an execution room.
  if (session.taskState === 'done') return 'done';
  if (session.taskState === 'archived') return 'ended';
  if (session.participants.some((p) => p.state === 'awaiting')) return 'awaiting';
  if (session.pendingApprovals > 0) return 'waiting';
  if (session.running.length > 0) return 'running';
  if (session.taskState === 'review') return 'review';
  if (session.taskState === 'draft' || session.taskState === 'ready') return session.taskState;
  if (session.status === 'ended') return 'ended';
  return 'idle';
}

export function openNewSession(projectId?: string): void {
  if (!getState().signedIn) {
    notify({
      kind: 'info',
      title: 'Tasks are shared',
      message: 'Sign in and add a shared workspace to start a task with your team.',
    });
    return;
  }
  setState({ newSessionOpen: true, newTaskProject: projectId ?? null });
}
