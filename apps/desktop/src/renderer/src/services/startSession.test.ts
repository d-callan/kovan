import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Session, User, Workspace } from '@kovan/shared';

const invoke = vi.hoisted(() => vi.fn());
const openProject = vi.hoisted(() => vi.fn());
const sendPrompt = vi.hoisted(() => vi.fn());

vi.mock('./api', () => ({ api: { invoke, on: vi.fn() } }));
vi.mock('./agent', () => ({ sendPrompt }));
vi.mock('./projects', () => ({ loadProjects: vi.fn(), openProject }));
vi.mock('./onboarding', () => ({ completeStep: vi.fn() }));
vi.mock('./collab', () => ({ loadPlan: vi.fn() }));
vi.mock('./agents', () => ({ loadAiAgents: vi.fn() }));
vi.mock('./flow', () => ({ loadActivity: vi.fn() }));
vi.mock('./team', () => ({ openTeamWorkspace: vi.fn(), reloadMembers: vi.fn() }));
vi.mock('./sync', () => ({ attachSync: vi.fn(), loadSubagents: vi.fn() }));
vi.mock('./workspace', () => ({ openWorkspace: vi.fn() }));

vi.stubGlobal('navigator', { userAgent: '' });

const { delegateMachineRun, joinSession, startSession } = await import('./sessions');
const { setState } = await import('../store');

const workspace = { id: 'w1', name: 'Repo' } as Workspace;
const readySession = { id: 's1', projectId: 'p1' } as Session;

describe('startSession ready-task creation', () => {
  beforeEach(() => {
    invoke.mockReset();
    openProject.mockReset();
    sendPrompt.mockReset();
    setState({ bindings: { w1: '/checkout' } });
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'brain:request') return { session: readySession };
      throw new Error(`unexpected ipc call ${channel}`);
    });
  });

  it('creates a machineless ready task and returns to its project instead of opening execution', async () => {
    const ok = await startSession({
      workspace,
      title: 'Write the onboarding plan',
      detail: 'Cover the first-run path and acceptance criteria.',
      newBranch: 'kovan/write-the-onboarding-plan',
      join: false,
      projectId: 'p1',
      taskState: 'ready',
    });

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'POST',
      '/api/workspaces/w1/sessions',
      expect.objectContaining({
        title: 'Write the onboarding plan',
        detail: 'Cover the first-run path and acceptance criteria.',
        branch: 'kovan/write-the-onboarding-plan',
        projectId: 'p1',
        taskState: 'ready',
      }),
    );
    expect(openProject).toHaveBeenCalledWith('p1');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('uses the task detail as the first instruction when a ready task is picked up', async () => {
    const task = {
      id: 's1',
      workspaceId: 'w1',
      projectId: 'p1',
      title: 'Write the onboarding plan',
      detail: 'Cover the first-run path and acceptance criteria.',
      branch: 'kovan/write-the-onboarding-plan',
      status: 'active',
      taskState: 'ready',
      participants: [],
    } as unknown as Session;
    const joined = {
      ...task,
      participants: [{ userId: 'me', mode: 'join', harness: 'devin', model: 'default' }],
    } as unknown as Session;
    const lane = {
      id: 'c1',
      title: 'Write the onboarding plan',
      updatedAt: 0,
      cost: 0,
      session: { id: 's1', workspaceId: 'w1', title: 'Write the onboarding plan' },
      root: '/repo',
      events: [],
      running: false,
      model: 'default',
      effort: null,
      mode: 'allow',
    };
    setState({
      user: { id: 'me' } as User,
      signedIn: true,
      connection: 'online',
      teamWorkspaces: [{ ...workspace, role: 'editor' } as Workspace],
      bindings: {},
      workspace: { root: '/repo', name: 'Repo', isRepo: true },
      conversation: null,
    });
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'session:precheck') return { ok: true };
      if (channel === 'brain:request') return { session: joined };
      if (channel === 'session:checkoutOf') return '/repo';
      if (channel === 'session:lane') return lane;
      throw new Error(`unexpected ipc call ${channel}`);
    });

    const ok = await joinSession(task, { harness: 'devin', model: 'default' });

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith('brain:request', 'POST', '/api/sessions/s1/join', {
      mode: 'join',
      harness: 'devin',
      model: 'default',
      overrideDependencies: false,
    });
    expect(sendPrompt).toHaveBeenCalledWith(
      'Cover the first-run path and acceptance criteria.',
      [],
    );
  });

  it('posts first machine instructions when a ready task is delegated', async () => {
    const ok = await delegateMachineRun('s1', {
      machine: 'm1',
      instructions: 'Implement the ready task.',
    });

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'POST',
      '/api/sessions/s1/machine-delegate',
      {
        machine: 'm1',
        instructions: 'Implement the ready task.',
        machineHarness: null,
        machineModel: null,
        overrideDependencies: false,
      },
    );
  });

  it('posts an explicit dependency override when the person chooses one', async () => {
    const ok = await delegateMachineRun('s1', {
      machine: 'm1',
      instructions: 'Start before the dependency finishes.',
      overrideDependencies: true,
    });

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'POST',
      '/api/sessions/s1/machine-delegate',
      expect.objectContaining({ overrideDependencies: true }),
    );
  });
});
