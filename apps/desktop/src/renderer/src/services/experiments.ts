import type {
  Experiment,
  ExperimentAgentExecutionInboxItem,
  ExperimentAgentRequest,
  ExperimentAgentRequestInboxItem,
  ExperimentExecutionStatus,
  ExperimentMessage,
  ExperimentParticipant,
  ExperimentRepositoryView,
  ServerMessage,
} from '@kovan/shared';
import type { HttpMethod } from '../../../shared/api';
import { getState, setState } from '../store';
import { api } from './api';
import { currentOrg } from './currentOrg';

function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  return (
    body === undefined
      ? api.invoke('brain:request', method, path)
      : api.invoke('brain:request', method, path, body)
  ) as Promise<T>;
}

interface HomeResponse {
  experiment: Experiment;
  participants: ExperimentParticipant[];
  messages: ExperimentMessage[];
  agentRequests: ExperimentAgentRequest[];
  execution: ExperimentExecutionStatus;
  repository: ExperimentRepositoryView | null;
}

export async function loadExperiments(orgId: string): Promise<void> {
  if (!getState().signedIn) {
    setState({ experiments: [] });
    return;
  }
  const res = await request<{ experiments: Experiment[] }>('GET', `/api/orgs/${orgId}/experiments`);
  if (currentOrg(getState())?.id === orgId) setState({ experiments: res.experiments });
}

export async function loadExperimentInbox(): Promise<void> {
  if (!getState().signedIn) {
    setState({ experimentRequestInbox: [], lentExperimentExecutions: [] });
    return;
  }
  const [requests, executions] = await Promise.all([
    request<{ requests: ExperimentAgentRequestInboxItem[] }>(
      'GET',
      '/api/me/experiment-agent-requests',
    ),
    request<{ executions: ExperimentAgentExecutionInboxItem[] }>(
      'GET',
      '/api/me/experiment-agent-executions',
    ),
  ]);
  setState({
    experimentRequestInbox: requests.requests,
    lentExperimentExecutions: executions.executions,
  });
}

export async function openExperiment(experimentId: string): Promise<void> {
  const existing = getState().experiments.find((experiment) => experiment.id === experimentId);
  setState({
    experimentHome: {
      experimentId,
      experiment: existing ?? null,
      participants: [],
      messages: [],
      agentRequests: [],
      execution: null,
      repository: null,
      error: null,
    },
  });
  await reloadExperimentHome(experimentId);
}

export function closeExperiment(): void {
  setState({ experimentHome: null });
}

export async function reloadExperimentHome(experimentId: string): Promise<void> {
  try {
    const home = await request<HomeResponse>('GET', `/api/experiments/${experimentId}/home`);
    const current = getState().experimentHome;
    if (current?.experimentId !== experimentId) return;
    setState({
      experimentHome: {
        experimentId,
        ...home,
        error: null,
      },
    });
  } catch (error) {
    const current = getState().experimentHome;
    if (current?.experimentId !== experimentId) return;
    setState({
      experimentHome: {
        ...current,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

export async function createExperiment(
  orgId: string,
  title: string,
  summary: string,
): Promise<Experiment> {
  const res = await request<{ experiment: Experiment }>('POST', `/api/orgs/${orgId}/experiments`, {
    title,
    summary,
  });
  await loadExperiments(orgId).catch(() => undefined);
  await openExperiment(res.experiment.id);
  return res.experiment;
}

export async function postExperimentMessage(experimentId: string, body: string): Promise<void> {
  await request('POST', `/api/experiments/${experimentId}/messages`, { body });
}

export async function answerExperimentAgentRequest(
  requestId: string,
  approve: boolean,
): Promise<void> {
  await request('POST', `/api/experiment-agent-requests/${requestId}/answer`, { approve });
  await loadExperimentInbox().catch(() => undefined);
}

export async function cancelExperimentExecution(
  experimentId: string,
  agentUserId: string,
): Promise<void> {
  await request('POST', `/api/experiments/${experimentId}/executions/${agentUserId}/cancel`, {});
  await loadExperimentInbox().catch(() => undefined);
  if (getState().experimentHome?.experimentId === experimentId)
    await reloadExperimentHome(experimentId);
}

export async function archiveExperiment(experimentId: string): Promise<void> {
  await request('POST', `/api/experiments/${experimentId}/archive`, {});
  await reloadExperimentHome(experimentId);
}

export async function reopenExperiment(experimentId: string): Promise<void> {
  await request('POST', `/api/experiments/${experimentId}/reopen`, {});
  await reloadExperimentHome(experimentId);
}

function handleExperimentRealtime(message: ServerMessage): void {
  if (message.type === 'experiment.message') {
    const home = getState().experimentHome;
    if (!home || home.experimentId !== message.message.experimentId) return;
    if (home.messages.some((item) => item.id === message.message.id)) return;
    setState({ experimentHome: { ...home, messages: [...home.messages, message.message] } });
    return;
  }
  if (message.type !== 'experiment.changed') return;
  void loadExperimentInbox().catch(() => undefined);
  const open = getState().experimentHome;
  if (open?.experimentId === message.experimentId) void reloadExperimentHome(message.experimentId);
  if (message.artifact === 'experiment') {
    const org = currentOrg(getState());
    if (org) void loadExperiments(org.id).catch(() => undefined);
  }
}

export function initExperiments(): void {
  api.on('brain:message', handleExperimentRealtime);
  api.on('connection:state', (state) => {
    if (state !== 'online' || !getState().signedIn) return;
    void loadExperimentInbox().catch(() => undefined);
    const open = getState().experimentHome;
    if (open) void reloadExperimentHome(open.experimentId);
  });
}
