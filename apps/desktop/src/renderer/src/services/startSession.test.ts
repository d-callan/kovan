import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Session, Workspace } from '@kovan/shared';

const invoke = vi.hoisted(() => vi.fn());
const openProject = vi.hoisted(() => vi.fn());

vi.mock('./api', () => ({ api: { invoke, on: vi.fn() } }));
vi.mock('./projects', () => ({ loadProjects: vi.fn(), openProject }));
vi.mock('./onboarding', () => ({ completeStep: vi.fn() }));
vi.mock('./collab', () => ({ loadPlan: vi.fn() }));
vi.mock('./agents', () => ({ loadAiAgents: vi.fn() }));
vi.mock('./flow', () => ({ loadActivity: vi.fn() }));
vi.mock('./team', () => ({ openTeamWorkspace: vi.fn(), reloadMembers: vi.fn() }));
vi.mock('./sync', () => ({ attachSync: vi.fn(), loadSubagents: vi.fn() }));
vi.mock('./workspace', () => ({ openWorkspace: vi.fn() }));

vi.stubGlobal('navigator', { userAgent: '' });

const { delegateMachineRun, startSession } = await import('./sessions');
const { setState } = await import('../store');

const workspace = { id: 'w1', name: 'Repo' } as Workspace;
const readySession = { id: 's1', projectId: 'p1' } as Session;

describe('startSession ready-task creation', () => {
  beforeEach(() => {
    invoke.mockReset();
    openProject.mockReset();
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
        branch: 'kovan/write-the-onboarding-plan',
        projectId: 'p1',
        taskState: 'ready',
      }),
    );
    expect(openProject).toHaveBeenCalledWith('p1');
    expect(invoke).toHaveBeenCalledTimes(1);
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
      },
    );
  });
});
