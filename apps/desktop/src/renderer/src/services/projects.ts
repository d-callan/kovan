import { isFullOrgRole } from '@kovan/shared';
import type {
  Activity,
  MergeTaskDrafts,
  Project,
  ProjectMessage,
  ProjectParticipant,
  ProjectPlan,
  ProjectGraduation,
  ProjectAgentRequest,
  OrgRole,
  ServerMessage,
  Task,
  TaskLifecycleState,
  UpdateTaskDraft,
  UpdateTaskOwner,
} from '@kovan/shared';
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
  tasks: Task[];
  activity: Activity[];
  messages: ProjectMessage[];
  plan: ProjectPlan;
  graduation: ProjectGraduation;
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

/** Full organization members visible to this caller, for owner choice; collaborators get none. */
export async function orgMemberCandidates(orgId: string): Promise<{ id: string; name: string }[]> {
  try {
    const { members } = await request<{
      members: {
        userId: string;
        name: string;
        role: OrgRole;
      }[];
    }>('GET', `/api/orgs/${orgId}/members`);
    return members
      .filter((member) => isFullOrgRole(member.role))
      .map((member) => ({ id: member.userId, name: member.name }));
  } catch {
    return [];
  }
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
      messages: [],
      plan: null,
      graduation: null,
      agentRequests: [],
      error: null,
    },
  });
  await reloadProjectHome(projectId);
}

/** Refreshes the open project home; access loss or removal shows honestly. */
export async function reloadProjectHome(projectId: string): Promise<void> {
  try {
    const [home, reqs] = await Promise.all([
      request<HomeResponse>('GET', `/api/projects/${projectId}/home`),
      request<{ requests: ProjectAgentRequest[] }>(
        'GET',
        `/api/projects/${projectId}/agent-requests`,
      ),
    ]);
    const current = getState().projectHome;
    if (current?.projectId !== projectId) return;
    const { tasks, ...rest } = home;
    setState({
      projectHome: {
        projectId,
        ...rest,
        sessions: tasks,
        agentRequests: reqs.requests,
        error: null,
      },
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

/** Saves the next plan revision; conflicts surface to the editor honestly. */
export async function saveProjectPlan(
  projectId: string,
  baseRevision: number,
  body: string,
): Promise<ProjectPlan> {
  const res = await request<{ plan: ProjectPlan }>('PUT', `/api/projects/${projectId}/plan`, {
    baseRevision,
    body,
  });
  const home = getState().projectHome;
  if (home?.projectId === projectId) setState({ projectHome: { ...home, plan: res.plan } });
  return res.plan;
}

/** Speaks in the open project's conversation; the stream itself arrives over realtime. */
export async function postProjectMessage(projectId: string, body: string): Promise<void> {
  await request('POST', `/api/projects/${projectId}/messages`, { body });
}

/** Creates draft task proposals in one batch; none of them starts executing. */
export async function createProjectTaskDrafts(projectId: string, titles: string[]): Promise<void> {
  await request('POST', `/api/projects/${projectId}/task-drafts`, {
    tasks: titles.map((title) => ({ title, after: [] })),
  });
  await reloadProjectHome(projectId);
}

/** Saves a person-reviewed draft proposal, including its dependency ordering. */
export async function updateTaskDraft(
  projectId: string,
  taskId: string,
  input: UpdateTaskDraft,
): Promise<void> {
  await request('PATCH', `/api/tasks/${taskId}/task-draft`, input);
  await reloadProjectHome(projectId);
}

/** Merges draft proposals into one surviving draft; nothing starts executing. */
export async function mergeTaskDrafts(
  projectId: string,
  taskId: string,
  input: MergeTaskDrafts,
): Promise<void> {
  await request('POST', `/api/tasks/${taskId}/task-draft/merge`, input);
  await reloadProjectHome(projectId);
}

/** Reassigns the accountable person for accepted work; ownership grants no execution authority. */
export async function updateTaskOwner(
  projectId: string,
  taskId: string,
  input: UpdateTaskOwner,
): Promise<void> {
  await request('PATCH', `/api/tasks/${taskId}/task-owner`, input);
  await reloadProjectHome(projectId);
}

/** Moves a durable task through its lifecycle; execution state remains the session's own. */
export async function setTaskLifecycle(
  projectId: string,
  taskId: string,
  state: TaskLifecycleState,
): Promise<void> {
  await request('PATCH', `/api/tasks/${taskId}/task-state`, { state });
  await reloadProjectHome(projectId);
}

/** Live conversation: a message for the open project appends; anything else refreshes nothing. */
/** Approves graduation as an owner-participant; unanimity flips the project to implementation. */
export async function approveGraduation(projectId: string): Promise<void> {
  await request('POST', `/api/projects/${projectId}/graduation-approval`);
  await reloadProjectHome(projectId);
}

/** Takes the caller's graduation approval back while the project is still planning. */
export async function rescindGraduation(projectId: string): Promise<void> {
  await request('DELETE', `/api/projects/${projectId}/graduation-approval`);
  await reloadProjectHome(projectId);
}

/** Returns the project to planning mode, clearing all approvals (owner action). */
export async function returnToPlanning(projectId: string): Promise<void> {
  await request('POST', `/api/projects/${projectId}/return-to-planning`);
  await reloadProjectHome(projectId);
}

/** The owner approves or declines lending their teammate; approval dispatches the work. */
export async function answerAgentRequest(
  projectId: string,
  requestId: string,
  approve: boolean,
): Promise<void> {
  await request('POST', `/api/agent-requests/${requestId}/answer`, { approve });
  await reloadProjectHome(projectId);
}

function handleProjectRealtime(message: ServerMessage): void {
  if (message.type === 'task') {
    const home = getState().projectHome;
    if (!home || message.task.projectId !== home.projectId) return;
    const without = home.sessions.filter((task) => task.id !== message.task.id);
    setState({
      projectHome: {
        ...home,
        sessions: message.task.taskState === 'archived' ? without : [message.task, ...without],
      },
    });
    return;
  }
  if (message.type === 'project.tasks') {
    const open = getState().projectHome;
    if (open?.projectId === message.projectId) void reloadProjectHome(open.projectId);
    return;
  }
  if (message.type === 'project.agent-request') {
    const open = getState().projectHome;
    if (open?.projectId === message.projectId) void reloadProjectHome(open.projectId);
    return;
  }
  if (message.type === 'project.graduation') {
    const openHome = getState().projectHome;
    if (openHome?.projectId === message.projectId) void reloadProjectHome(openHome.projectId);
    return;
  }
  if (message.type === 'project.plan') {
    const open = getState().projectHome;
    // A newer revision landed elsewhere: reload so the view never edits a silently stale base.
    if (open?.projectId === message.projectId && (open.plan?.revision ?? 0) < message.revision)
      void reloadProjectHome(open.projectId);
    return;
  }
  if (message.type !== 'project.message') return;
  const home = getState().projectHome;
  if (!home || home.projectId !== message.message.projectId) return;
  if (home.messages.some((m) => m.id === message.message.id)) return;
  setState({ projectHome: { ...home, messages: [...home.messages, message.message] } });
}

export function initProjects(): void {
  api.on('brain:message', handleProjectRealtime);
}
