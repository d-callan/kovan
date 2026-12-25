import type {
  AgentSpendStats,
  AiAgent,
  Learning,
  ServerMessage,
  Session,
  Workspace,
} from '@kovan/shared';
import type { HttpMethod } from '../../../shared/api';
import { getState, reportError, setState, toast } from '../store';
import { api } from './api';
import { t } from '../i18n';
import { agentRoleById, suggestRoleIds, TEAMMATE_NAMES } from '@kovan/shared';
import { roleInstructions } from './roleInstructions';
import { JEV_MODEL_ID, parseCustomModelId, type AgentOption } from '../../../shared/agent';

function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  return (
    body === undefined
      ? api.invoke('brain:request', method, path)
      : api.invoke('brain:request', method, path, body)
  ) as Promise<T>;
}

export function initAgents(): void {
  api.on('brain:message', handle);
}

function handle(message: ServerMessage): void {
  switch (message.type) {
    case 'learning': {
      const l = message.learning;
      setState((s) => {
        const list = (s.learnings[l.workspaceId] ?? []).filter((x) => x.id !== l.id);
        return {
          learnings: {
            ...s.learnings,
            [l.workspaceId]: l.status === 'forgotten' ? list : [l, ...list],
          },
        };
      });
      return;
    }
    case 'members':
      void loadAiAgents(message.workspaceId);
      return;
    default:
      return;
  }
}

// ---------- AI teammates ----------

export async function loadAiAgents(workspaceId: string): Promise<void> {
  const r = await request<{ agents: AiAgent[] }>(
    'GET',
    `/api/workspaces/${workspaceId}/agents`,
  ).catch(() => null);
  if (r) setState((s) => ({ aiAgents: { ...s.aiAgents, [workspaceId]: r.agents } }));
}

export interface AiAgentInput {
  name: string;
  model: string;
  effort: AiAgent['effort'];
  mode: AiAgent['mode'];
  instructions: string;
  /** Its job title when it came from a catalog role; null for a custom teammate. */
  role?: string | null;
  /** USD a month (owners set it); null: no limit of its own. */
  monthlyLimit: number | null;
}

export async function createAiAgent(workspaceId: string, input: AiAgentInput): Promise<boolean> {
  try {
    const { agent } = await request<{ agent: AiAgent }>(
      'POST',
      `/api/workspaces/${workspaceId}/agents`,
      input,
    );
    await loadAiAgents(workspaceId);
    toast(`${agent.name} joined the workspace as an AI teammate.`);
    return true;
  } catch (error) {
    reportError(error);
    return false;
  }
}

/**
 * Creates AI teammates from catalog roles: a person's name each, the model the person already
 * chose, editing freely and a monthly limit of $10
 * each for an owner. Returns the new teammates in the order of `roleIds`.
 */
export async function createTeammates(workspaceId: string, roleIds: string[]): Promise<AiAgent[]> {
  const state = getState();
  const taken = new Set<string>([
    ...(state.aiAgents[workspaceId] ?? []).map((a) => a.name.toLowerCase()),
    ...(state.members[workspaceId]?.members ?? []).map((m) => m.name.toLowerCase()),
  ]);
  const names = TEAMMATE_NAMES.filter((n) => !taken.has(n.toLowerCase()));
  const owner = state.teamWorkspaces.find((w) => w.id === workspaceId)?.role === 'owner';
  const chosen =
    state.settings.agentOrder.find((step) => step.harness === 'kovan')?.model ?? JEV_MODEL_ID;
  // A model of a provider only this person has would fail for everyone else: JevRouter instead.
  const model = parseCustomModelId(chosen) ? JEV_MODEL_ID : chosen;
  const made: AiAgent[] = [];
  try {
    for (const id of roleIds) {
      const role = agentRoleById(id);
      const name = names.shift();
      if (!role || !name) continue;
      const { agent } = await request<{ agent: AiAgent }>(
        'POST',
        `/api/workspaces/${workspaceId}/agents`,
        {
          name,
          model,
          effort: null,
          mode: 'allow',
          instructions: roleInstructions(id),
          role: role.title,
          monthlyLimit: owner ? 10 : null,
        },
      );
      made.push(agent);
    }
    if (made.length)
      toast(
        t('{names} joined the workspace as AI teammates.', {
          names: made.map((a) => a.name).join(', '),
        }),
      );
  } catch (error) {
    reportError(error);
  } finally {
    await loadAiAgents(workspaceId);
  }
  return made;
}

/**
 * Sets a team up for the person: a lead and two builders. With a goal, the builders are the roles
 * it points to; without one, a full-stack developer and a code reviewer.
 */
export function createDefaultTeam(workspaceId: string, goal?: string): Promise<AiAgent[]> {
  return createTeammates(
    workspaceId,
    goal ? suggestRoleIds(goal) : ['tech-lead', 'fullstack-developer', 'code-reviewer'],
  );
}

export async function updateAiAgent(
  agent: AiAgent,
  patch: Partial<AiAgentInput>,
): Promise<boolean> {
  try {
    await request('PATCH', `/api/agents/${agent.id}`, patch);
    await loadAiAgents(agent.workspaceId);
    return true;
  } catch (error) {
    reportError(error);
    return false;
  }
}

export async function retireAiAgent(agent: AiAgent): Promise<void> {
  if (!window.confirm(`Retire ${agent.name}? Its history stays; it takes no more work.`)) return;
  try {
    await request('DELETE', `/api/agents/${agent.id}`);
    await loadAiAgents(agent.workspaceId);
  } catch (error) {
    reportError(error);
  }
}

/** Adds an AI participant to a session. Work starts only when someone mentions or delegates to it. */
export async function addAiToSession(
  session: Session,
  agentId: string,
  execution?: AgentOption | null,
): Promise<void> {
  try {
    execution ??= getState().settings.agentOrder[0] ?? null;
    const { session: updated } = await request<{ session: Session }>(
      'POST',
      `/api/sessions/${session.id}/agents`,
      {
        agentId,
        harness: execution?.harness ?? null,
        model: execution?.model ?? null,
      },
    );
    setState((s) =>
      s.room?.sessionId === session.id ? { room: { ...s.room, session: updated } } : {},
    );
    const added = updated.participants.find((p) => p.userId === agentId);
    if (added) toast(`${added.name} is in the session. Give it a task in its lane when ready.`);
  } catch (error) {
    reportError(error);
  }
}

// ---------- learning ----------

export async function loadLearnings(workspaceId: string): Promise<void> {
  const r = await request<{ learnings: Learning[] }>(
    'GET',
    `/api/workspaces/${workspaceId}/learnings`,
  ).catch(() => null);
  if (r) setState((s) => ({ learnings: { ...s.learnings, [workspaceId]: r.learnings } }));
}

export async function updateLearning(
  learning: Learning,
  patch: { text?: string; status?: 'accepted' | 'forgotten' },
): Promise<void> {
  await request('PATCH', `/api/learnings/${learning.id}`, patch).catch(reportError);
}

/** The AI teammates of the workspace a session belongs to (loaded on demand). */
export function aiAgentsOf(workspaceId: string): AiAgent[] {
  return getState().aiAgents[workspaceId] ?? [];
}

/** What agents spent in a workspace this month, and what a finished task costs there. */
export async function loadAgentSpend(workspaceId: string): Promise<AgentSpendStats | null> {
  return request<{ stats: AgentSpendStats }>('GET', `/api/workspaces/${workspaceId}/agent-spend`)
    .then((r) => r.stats)
    .catch(() => null);
}

/** Sets (or removes, with null) the workspace's monthly limit for AI teammates. Owners only. */
export async function setAgentMonthlyLimit(
  workspaceId: string,
  agentMonthlyLimit: number | null,
): Promise<boolean> {
  try {
    await request<{ workspace: Workspace }>('PATCH', `/api/workspaces/${workspaceId}`, {
      agentMonthlyLimit,
    });
    toast(agentMonthlyLimit === null ? 'Monthly agent limit removed' : 'Monthly agent limit saved');
    return true;
  } catch (error) {
    reportError(error);
    return false;
  }
}

/** Prices (USD per million tokens) by model, from Kovan's catalog: when the app's own list
 * couldn't load (no key, the provider down), agent cost estimates still have them. */
let catalogPrices: Promise<Record<string, { input: number; output: number }>> | null = null;

export function loadCatalogPrices(): Promise<Record<string, { input: number; output: number }>> {
  catalogPrices ??= request<{ data?: { id: string; pricing?: Record<string, unknown> }[] }>(
    'GET',
    '/api/catalog/models',
  )
    .then(({ data }) => {
      const out: Record<string, { input: number; output: number }> = {};
      for (const m of data ?? []) {
        const input = Number(m.pricing?.['prompt']);
        const output = Number(m.pricing?.['completion']);
        if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0)
          out[m.id] = { input: input * 1_000_000, output: output * 1_000_000 };
      }
      return out;
    })
    .catch(() => {
      catalogPrices = null;
      return {};
    });
  return catalogPrices;
}
