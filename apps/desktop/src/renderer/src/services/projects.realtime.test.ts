import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerMessage, Session, TaskLifecycleState } from '@kovan/shared';

const on = vi.hoisted(() => vi.fn());

vi.mock('./api', () => ({ api: { invoke: vi.fn(), on } }));

const { initProjects } = await import('./projects');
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
