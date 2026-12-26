import type { Activity, Project, ProjectParticipant, Session } from '@kovan/shared';
import type { HttpMethod } from '../../../shared/api';
import { api } from './api';
import { getState, setState } from '../store';

function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  return (
    body === undefined
      ? api.invoke('brain:request', method, path)
      : api.invoke('brain:request', method, path, body)
  ) as Promise<T>;
}

interface HomeResponse {
  project: Project;
  participants: ProjectParticipant[];
  sessions: Session[];
  activity: Activity[];
}

/** Projects of every visible workspace, for grouping the sidebar. Same trigger as the board. */
export async function loadProjects(): Promise<void> {
  const s = getState();
  if (!s.signedIn) {
    setState({ orgProjects: [] });
    return;
  }
  const found = await Promise.all(
    s.teamWorkspaces.map(async (w) => {
      try {
        return (await request<{ projects: Project[] }>('GET', `/api/workspaces/${w.id}/projects`))
          .projects;
      } catch {
        return getState().orgProjects.filter((p) => p.workspaceId === w.id);
      }
    }),
  );
  setState({ orgProjects: found.flat() });
}

/** Opens a project's home page, loading what the server aggregates for it. */
export async function openProject(projectId: string): Promise<void> {
  setState({
    view: 'project',
    projectHome: {
      projectId,
      project: getState().orgProjects.find((p) => p.id === projectId) ?? null,
      participants: [],
      sessions: [],
      activity: [],
      error: null,
    },
  });
  await reloadProjectHome(projectId);
}

/** Refreshes the open project home; access loss or removal shows honestly. */
export async function reloadProjectHome(projectId: string): Promise<void> {
  try {
    const home = await request<HomeResponse>('GET', `/api/projects/${projectId}/home`);
    const current = getState().projectHome;
    if (current?.projectId !== projectId) return;
    setState({
      projectHome: { projectId, ...home, error: null },
    });
  } catch (error) {
    const current = getState().projectHome;
    if (current?.projectId !== projectId) return;
    setState({
      projectHome: {
        ...current,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
}
