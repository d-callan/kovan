import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerMessage, Session, TaskLifecycleState } from '@kovan/shared';

const invoke = vi.hoisted(() => vi.fn());
const on = vi.hoisted(() => vi.fn());

vi.mock('./api', () => ({ api: { invoke, on } }));

const { createProjectTaskDrafts, initProjects, mergeTaskDrafts, updateTaskDraft, updateTaskOwner } =
  await import('./projects');
const { getState, setState } = await import('../store');

type RealtimeHandler = (message: ServerMessage) => void;
let realtime: RealtimeHandler;

function task(id: string, taskState: TaskLifecycleState, projectId = 'p1'): Session {
  return { id, projectId, taskState, title: id } as unknown as Session;
}

function openHome(sessions: Session[]): void {
  setState({
    projectHome: {
      projectId: 'p1',
      project: null,
      participants: [],
      sessions,
      activity: [],
      messages: [],
      plan: null,
      graduation: null,
      agentRequests: [],
      error: null,
    },
  });
}

describe('project home realtime task updates', () => {
  beforeAll(() => {
    initProjects();
    const registration = on.mock.calls.find(([channel]) => channel === 'brain:message');
    if (!registration) throw new Error('project realtime handler was not registered');
    realtime = registration[1] as RealtimeHandler;
  });

  it('updates a task in the open project as its lifecycle changes', () => {
    openHome([task('dependent', 'ready'), task('dependency', 'active')]);

    realtime({ type: 'session', session: task('dependency', 'done') });

    const home = getState().projectHome;
    expect(home?.sessions.map((s) => s.id)).toEqual(['dependency', 'dependent']);
    expect(home?.sessions[0]?.taskState).toBe('done');
  });

  it('removes archived tasks and ignores sessions from other projects', () => {
    openHome([task('dependent', 'ready'), task('dependency', 'done')]);

    realtime({ type: 'session', session: task('dependency', 'archived') });
    expect(getState().projectHome?.sessions.map((s) => s.id)).toEqual(['dependent']);

    realtime({ type: 'session', session: task('elsewhere', 'ready', 'p2') });
    expect(getState().projectHome?.sessions.map((s) => s.id)).toEqual(['dependent']);
  });
});

describe('manual draft creation', () => {
  it('marks one-line manual drafts explicitly independent when posting them', async () => {
    invoke.mockReset();
    invoke.mockImplementation(async (_channel: string, method: string, path: string) => {
      if (method === 'POST') return { sessions: [] };
      if (method === 'GET' && path === '/api/projects/p1/home')
        return {
          project: null,
          participants: [],
          sessions: [],
          activity: [],
          messages: [],
          plan: null,
          graduation: null,
        };
      if (method === 'GET' && path === '/api/projects/p1/agent-requests') return { requests: [] };
      throw new Error(`unexpected request ${method} ${path}`);
    });

    await createProjectTaskDrafts('p1', ['Independent manual draft']);

    expect(invoke).toHaveBeenCalledWith('brain:request', 'POST', '/api/projects/p1/task-drafts', {
      tasks: [{ title: 'Independent manual draft', after: [] }],
    });
  });
});

describe('draft proposal editing', () => {
  it('posts the revision to the draft endpoint and reloads the project home', async () => {
    invoke.mockReset();
    invoke.mockImplementation(async (_channel: string, method: string, path: string) => {
      if (method === 'PATCH') return { session: task('draft-task', 'draft') };
      if (method === 'GET' && path === '/api/projects/p1/home')
        return {
          project: null,
          participants: [],
          sessions: [],
          activity: [],
          messages: [],
          plan: null,
          graduation: null,
        };
      if (method === 'GET' && path === '/api/projects/p1/agent-requests') return { requests: [] };
      throw new Error(`unexpected request ${method} ${path}`);
    });

    await updateTaskDraft('p1', 'draft-task', {
      title: 'Revised proposal',
      detail: 'Build the small version first.',
      dependsOn: ['00000000-0000-4000-8000-000000000001'],
      ownerId: null,
    });

    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'PATCH',
      '/api/sessions/draft-task/task-draft',
      {
        title: 'Revised proposal',
        detail: 'Build the small version first.',
        dependsOn: ['00000000-0000-4000-8000-000000000001'],
        ownerId: null,
      },
    );
    expect(invoke).toHaveBeenCalledWith('brain:request', 'GET', '/api/projects/p1/home');
  });
});

describe('draft proposal merging', () => {
  it('posts the merge to the surviving draft endpoint and reloads the project home', async () => {
    invoke.mockReset();
    invoke.mockImplementation(async (_channel: string, method: string, path: string) => {
      if (method === 'POST') return { session: task('target-draft', 'draft') };
      if (method === 'GET' && path === '/api/projects/p1/home')
        return {
          project: null,
          participants: [],
          sessions: [],
          activity: [],
          messages: [],
          plan: null,
          graduation: null,
        };
      if (method === 'GET' && path === '/api/projects/p1/agent-requests') return { requests: [] };
      throw new Error(`unexpected request ${method} ${path}`);
    });

    await mergeTaskDrafts('p1', 'target-draft', {
      sourceIds: ['00000000-0000-4000-8000-000000000002'],
      title: 'Combined proposal',
      detail: 'Combined scope.',
      ownerId: null,
    });

    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'POST',
      '/api/sessions/target-draft/task-draft/merge',
      {
        sourceIds: ['00000000-0000-4000-8000-000000000002'],
        title: 'Combined proposal',
        detail: 'Combined scope.',
        ownerId: null,
      },
    );
    expect(invoke).toHaveBeenCalledWith('brain:request', 'GET', '/api/projects/p1/home');
  });
});

describe('task owner reassignment', () => {
  it('posts the owner to the task endpoint and reloads the project home', async () => {
    invoke.mockReset();
    invoke.mockImplementation(async (_channel: string, method: string, path: string) => {
      if (method === 'PATCH') return { session: task('ready-task', 'ready') };
      if (method === 'GET' && path === '/api/projects/p1/home')
        return {
          project: null,
          participants: [],
          sessions: [],
          activity: [],
          messages: [],
          plan: null,
          graduation: null,
        };
      if (method === 'GET' && path === '/api/projects/p1/agent-requests') return { requests: [] };
      throw new Error(`unexpected request ${method} ${path}`);
    });

    await updateTaskOwner('p1', 'ready-task', {
      ownerId: '00000000-0000-4000-8000-000000000002',
    });

    expect(invoke).toHaveBeenCalledWith(
      'brain:request',
      'PATCH',
      '/api/sessions/ready-task/task-owner',
      { ownerId: '00000000-0000-4000-8000-000000000002' },
    );
    expect(invoke).toHaveBeenCalledWith('brain:request', 'GET', '/api/projects/p1/home');
  });
});
