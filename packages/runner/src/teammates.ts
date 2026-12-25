import type { AgentEvent, ApprovalRequest } from '@kovan/harness';
import type {
  AgentSpendReply,
  AiAgent,
  LaneEvent,
  MentionReply,
  MentionStatus,
  ServerMessage,
  Session,
} from '@kovan/shared';
import type { ExecutionBinding, LiveAgent } from './run.js';
import type { SubagentOutcome, SubagentRunner } from './subagents.js';

/** A teammate called into a conversation with @. */
export interface CalledIn {
  /** The conversation so far, as the teammate should read it (cut to a readable size). */
  context: string | null;
  /** Where its answer goes. */
  reply?: MentionReply | undefined;
}

/** One task for an AI teammate: written in its lane, or a call with @. */
interface SoloTask {
  /** The lane message or call it answers. */
  id: string;
  text: string;
  fromUserId: string;
  fromName: string;
  mention?: CalledIn | undefined;
}

export interface TeammateDeps {
  request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    path: string,
    body?: unknown,
    options?: { fence?: string },
  ): Promise<T>;
  me(): { id: string; name: string } | null;
  /** Streams an AI teammate's lane (this machine runs it). */
  laneEvent(sessionId: string, event: LaneEvent, touched: string[], agentId: string): void;
  subagents: Pick<SubagentRunner, 'start' | 'discard' | 'rework'>;
  /**
   * The host machine's execution choice for a directly delegated AI teammate. `preference` is
   * the harness/model stored on the lane when the teammate joined; null returns to the host's
   * current default. A null binding uses the teammate's catalog model on Kovan's built-in runner.
   */
  execution?(
    agent: AiAgent,
    preference?: { harness: string; model: string } | null,
  ): Promise<ExecutionBinding | null>;
  /** The session's checkout on this machine, if it has one. */
  checkoutOf(session: Session): Promise<string | null>;
  /** Tells the person on this machine something (a task can't start here). */
  notify(title: string, body: string): void;
}

function relative(event: AgentEvent, root: string): LaneEvent {
  // Teammates' checkouts live elsewhere: paths go out relative to the repository.
  const text = JSON.stringify(event).split(`${root}/`).join('');
  return JSON.parse(text) as LaneEvent;
}

/**
 * Runs AI teammates' direct tasks on this machine. Each task gets its own checked worktree
 * through the subagent runner; mentions called into conversations use the same execution path,
 * but ask the caller before edits and commands.
 */
export class TeammateRunner {
  /** Tasks people gave one AI teammate directly, by agent. */
  private readonly solo = new Map<string, { agent?: LiveAgent | undefined; queue: SoloTask[] }>();
  /** A called-in teammate's approvals waiting for an answer, by `${agentId}:${requestId}`. */
  private readonly asks = new Map<string, (approved: boolean) => void>();

  constructor(private readonly deps: TeammateDeps) {}

  /**
   * Someone wrote in an AI teammate's lane (it runs here): guidance for its running task, or a
   * new task.
   */
  async direct(input: {
    sessionId: string;
    agentId: string;
    text: string;
    id: string;
    fromUserId: string;
    fromName: string;
    /** It was called in with @ from a conversation: it asks before edits and commands. */
    mention?: CalledIn | undefined;
  }): Promise<void> {
    const steer = {
      id: input.id,
      text: input.text,
      fromUserId: input.fromUserId,
      fromName: input.fromName,
    };
    const task: SoloTask = {
      id: input.id,
      text: input.text,
      fromUserId: input.fromUserId,
      fromName: input.fromName,
      mention: input.mention,
    };
    const busy = this.solo.get(input.agentId);
    if (busy) {
      // A call from a conversation is its own task, with its own context and asker.
      if (!input.mention && busy.agent?.steer(steer)) return;
      busy.queue.push(task);
      return;
    }
    const { session } = await this.deps.request<{ session: Session }>(
      'GET',
      `/api/sessions/${input.sessionId}`,
    );
    const lane = session.participants.find((p) => p.userId === input.agentId);
    if (lane?.kind !== 'agent' || lane.hostId !== this.deps.me()?.id) return;
    const root = await this.deps.checkoutOf(session);
    if (!root) {
      this.deps.notify(
        `${lane.name} has a task`,
        `Open "${session.title}" on this machine so ${lane.name} can work on it.`,
      );
      await this.answerCall(
        session.id,
        input.agentId,
        task,
        'failed',
        `the session isn't open on the machine that runs ${lane.name}`,
      );
      return;
    }
    const { agents } = await this.deps.request<{ agents: AiAgent[] }>(
      'GET',
      `/api/workspaces/${session.workspaceId}/agents`,
    );
    const agent = agents.find((a) => a.id === input.agentId);
    if (!agent) return;
    // Its own monthly limit, or the workspace's, is reached: the task doesn't start.
    const may = await this.spend(session.id, agent.id, 0);
    if (may?.over) {
      this.deps.laneEvent(
        session.id,
        { type: 'user', text: input.text, attachments: [], at: Date.now() },
        [],
        agent.id,
      );
      this.deps.laneEvent(
        session.id,
        { type: 'notice', tone: 'warn', text: `Not started: ${may.over}.` },
        [],
        agent.id,
      );
      this.deps.notify(`${lane.name} didn't start`, `${may.over}.`);
      await this.answerCall(session.id, agent.id, task, 'failed', may.over);
      return;
    }
    const job = { queue: [task], agent: undefined as LiveAgent | undefined };
    this.solo.set(agent.id, job);
    try {
      while (job.queue.length)
        await this.solo1(session, root, agent, job.queue.shift()!, job, {
          harness: lane.harness,
          model: lane.model,
        });
    } finally {
      this.solo.delete(agent.id);
    }
  }

  private async solo1(
    session: Session,
    root: string,
    agent: AiAgent,
    task: SoloTask,
    job: { queue: SoloTask[]; agent?: LiveAgent | undefined },
    laneExecution?: { harness: string | null; model: string | null },
  ): Promise<void> {
    const { text, fromUserId, fromName, mention } = task;
    let stopped = false;
    await this.answerCall(session.id, agent.id, task, 'working', null);
    const prompt = (
      mention
        ? [
            `You are ${agent.name}, an AI teammate in the shared session "${session.title}". ${fromName} called you into a conversation.`,
            agent.instructions ? `About you: ${agent.instructions}` : '',
            '',
            mention.context ? `The conversation so far:\n${mention.context}` : '',
            '',
            `${fromName} asked you: ${text}`,
            '',
            `Read the code here as much as you need (a copy of the session's repository, with the work so far). Do what the request needs: often that is a careful answer, sometimes a change. Editing files and running commands each wait for ${fromName}'s approval, so ask only for what you need; do not commit, push or switch branches.`,
            `Your reply goes back into the conversation, to ${fromName}: be concrete (files, lines, what is wrong and why, what to do). If you changed files, say what you changed.`,
          ]
        : [
            `You are ${agent.name}, an AI teammate in the shared session "${session.title}".`,
            agent.instructions ? `About you: ${agent.instructions}` : '',
            '',
            `${fromName} asked you: ${text}`,
            '',
            'You work alone in your own copy of the repository. Make the change in the files here; do not commit, push or switch branches.',
            'When you\'re done, reply in one or two sentences on what you changed. If you learned something durable about this codebase, end with one line starting with "Learned:".',
          ]
    )
      .filter((l, i, all) => l !== '' || all[i - 1] !== '')
      .join('\n');
    const preference =
      laneExecution?.harness && laneExecution.model
        ? { harness: laneExecution.harness, model: laneExecution.model }
        : null;
    const executionPromise = this.deps.execution?.(agent, preference);
    const execution = executionPromise ? await executionPromise : null;
    // The binding is chosen here, when work starts, not when the participant was added: keep
    // what everyone sees in the lane honest if the host's execution order changed meanwhile.
    void this.deps
      .request('PATCH', `/api/sessions/${session.id}/agents/${agent.id}/execution`, {
        harness: execution?.harness ?? 'kovan',
        model: execution?.model ?? agent.model,
      })
      .catch(() => undefined);
    const outcome = await new Promise<SubagentOutcome>((resolve) => {
      this.deps.laneEvent(
        session.id,
        { type: 'user', text, attachments: [], at: Date.now() },
        [],
        agent.id,
      );
      if (execution?.harness && execution.harness !== 'kovan')
        this.deps.laneEvent(
          session.id,
          {
            type: 'notice',
            tone: 'info',
            text: `Running with ${execution.harness} on this machine.`,
          },
          [],
          agent.id,
        );
      void this.deps.subagents
        .start({
          sessionId: session.id,
          parentRoot: root,
          task: `${agent.name}: ${text.split('\n')[0]!.slice(0, 160)}`,
          model: execution?.model ?? agent.model,
          effort: execution?.effort ?? agent.effort,
          ...(execution?.harness && execution.harness !== 'kovan'
            ? { harness: execution.harness }
            : {}),
          ...(execution?.account ? { account: execution.account } : {}),
          parentMode: agent.mode,
          ...(mention ? { askFirst: (request) => this.ask(agent.id, request) } : {}),
          persona: {
            agentId: agent.id,
            name: agent.name,
            prompt,
            onEvent: (event) => {
              // Its approvals are for whoever called it in (their phone hears about them).
              this.deps.laneEvent(
                session.id,
                mention && event.type === 'approval'
                  ? { ...relative(event, root), askerId: fromUserId }
                  : relative(event, root),
                [],
                agent.id,
              );
              // What it spends counts against its limit and the workspace's; past either, it
              // stops (and what was queued for it with it).
              if (event.type === 'usage' && event.usage.cost)
                void this.spend(session.id, agent.id, event.usage.cost).then((r) => {
                  if (!r?.over || stopped) return;
                  stopped = true;
                  job.queue.length = 0;
                  job.agent?.stop();
                  this.deps.laneEvent(
                    session.id,
                    { type: 'notice', tone: 'warn', text: `Stopped: ${r.over}.` },
                    [],
                    agent.id,
                  );
                  this.deps.notify(`${agent.name} stopped`, `${r.over}.`);
                });
            },
            onAgent: (a) => (job.agent = a),
            onSettled: resolve,
          },
        })
        .catch((error: unknown) => {
          const detail = (error as Error).message;
          this.deps.laneEvent(
            session.id,
            { type: 'notice', tone: 'warn', text: `Could not start: ${detail}` },
            [],
            agent.id,
          );
          resolve({
            status: 'failed',
            detail,
            reply: null,
            checks: { passed: 0, total: 0 },
            results: [],
            verification: 'failed',
            untested: [],
            impact: null,
          });
        });
    });
    job.agent = undefined;
    await this.answerCall(
      session.id,
      agent.id,
      task,
      outcome.status === 'answered'
        ? 'answered'
        : outcome.status === 'integrated'
          ? 'changed'
          : outcome.status === 'cancelled'
            ? 'stopped'
            : 'failed',
      outcome.status === 'answered' || outcome.status === 'integrated'
        ? (outcome.reply?.trim() ?? null)
        : (outcome.detail ?? outcome.reply?.trim() ?? null),
    );
    const learned = /^\s*Learned:\s*(.+)$/im.exec(outcome.reply ?? '')?.[1]?.trim();
    if (learned && outcome.status === 'integrated')
      await this.deps
        .request('POST', `/api/workspaces/${session.workspaceId}/learnings`, {
          kind: 'knowledge',
          text: learned.slice(0, 1000),
          verified: true,
          evidence: `${agent.name}: "${text.slice(0, 120)}" passed ${outcome.checks.passed}/${outcome.checks.total} checks`,
        })
        .catch(() => undefined);
  }

  /** Tells the conversation a teammate was called into how the call stands (nothing otherwise). */
  private async answerCall(
    sessionId: string,
    agentId: string,
    task: SoloTask,
    status: MentionStatus,
    text: string | null,
  ): Promise<void> {
    if (!task.mention?.reply) return;
    await this.deps
      .request('POST', `/api/sessions/${sessionId}/mention/answer`, {
        agentId,
        requestId: task.id,
        askerId: task.fromUserId,
        reply: task.mention.reply,
        status,
        text: text?.slice(0, 20_000) ?? null,
        asked: status === 'working' ? task.text : null,
      })
      .catch((error: unknown) => console.warn('Teammate answer not delivered:', error));
  }

  /** Waits for someone to answer a called-in teammate's approval (in the app or on a phone). */
  private ask(agentId: string, request: ApprovalRequest): Promise<boolean> {
    return new Promise((resolve) => this.asks.set(`${agentId}:${request.id}`, resolve));
  }

  /** What an AI teammate's direct task cost (0 asks); the Brain says when it must stop. */
  private spend(sessionId: string, agentId: string, amount: number) {
    return this.deps
      .request<AgentSpendReply>('POST', `/api/agents/${agentId}/spend`, { sessionId, amount })
      .catch(() => null);
  }

  stopAll(): void {
    for (const job of this.solo.values()) {
      job.queue.length = 0;
      job.agent?.stop();
    }
  }

  onMessage(message: ServerMessage): void {
    if (message.type !== 'approval') return;
    const { laneUserId, requestId, status } = message.approval;
    const key = `${laneUserId}:${requestId}`;
    const answer = this.asks.get(key);
    if (!answer || status === 'pending') return;
    this.asks.delete(key);
    answer(status === 'approved');
  }
}
