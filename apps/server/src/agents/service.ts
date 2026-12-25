import {
  can,
  type AgentSpendReply,
  type AgentSpendSchema,
  type AgentSpendStats,
  type AiAgent,
  type CreateAiAgentSchema,
  type CreateLearningSchema,
  type Learning,
  type Mention,
  type MentionAnswer,
  type CommentAnchor,
  type ServerMessage,
  type UpdateAiAgentSchema,
  type UpdateLearningSchema,
} from '@kovan/shared';
import { NO_PUSH, type PushSink } from '../push/service.js';
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { authorize, getRole } from '../authz.js';
import type { Encryptor } from '../crypto.js';
import type { Db } from '../db/client.js';
import {
  agentSpend,
  aiAgents,
  comments,
  learnings,
  planSteps,
  sessions as sessionsTable,
  sessionParticipants,
  users,
  workspaceMembers,
  workspaces,
} from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import type { FlowBroadcast } from '../sessions/flow.js';
import { redactText } from '../sessions/redact.js';
import type { SessionService } from '../sessions/service.js';

export interface AgentBroadcast extends FlowBroadcast {
  sendWorkspace(workspaceId: string, message: ServerMessage): void;
}

type LearningRow = typeof learnings.$inferSelect;

const isUuid = (id: string) => /^[0-9a-f-]{36}$/i.test(id);
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;

/**
 * AI teammates and what they learn. AI teammates are workspace members of kind "agent";
 * their work runs on the machine of whoever puts them to work, who pays. Direct task spend
 * is kept here: every finished turn reports its cost, and the teammate stops when its limit
 * or the workspace limit is reached.
 */
export class AgentService {
  push: PushSink = NO_PUSH;

  constructor(
    private readonly db: Db,
    private readonly enc: Encryptor,
    private readonly out: AgentBroadcast,
    private readonly sessions: SessionService,
  ) {}

  // ---------- AI teammates ----------

  private async agentRow(agentId: string) {
    if (!isUuid(agentId)) throw notFound('AI teammate not found');
    const [row] = await this.db
      .select({ a: aiAgents, name: users.name })
      .from(aiAgents)
      .innerJoin(users, eq(users.id, aiAgents.userId))
      .where(eq(aiAgents.userId, agentId));
    if (!row) throw notFound('AI teammate not found');
    return row;
  }

  private async toAgent(row: { a: typeof aiAgents.$inferSelect; name: string }): Promise<AiAgent> {
    return {
      id: row.a.userId,
      workspaceId: row.a.workspaceId,
      name: row.name,
      model: row.a.model,
      effort: row.a.effort,
      mode: row.a.mode,
      instructions: row.a.instructions,
      role: row.a.role,
      monthlyLimit: row.a.monthlyLimit,
      monthSpent: await this.agentMonthSpent(row.a.userId),
      createdBy: row.a.createdBy,
      createdByName: row.a.createdBy ? await this.sessions.nameOf(row.a.createdBy) : null,
      archived: row.a.archivedAt !== null,
      createdAt: row.a.createdAt.toISOString(),
    };
  }

  async listAgents(workspaceId: string, userId: string): Promise<AiAgent[]> {
    await authorize(this.db, workspaceId, userId, 'session.view');
    const rows = await this.db
      .select({ a: aiAgents, name: users.name })
      .from(aiAgents)
      .innerJoin(users, eq(users.id, aiAgents.userId))
      .where(and(eq(aiAgents.workspaceId, workspaceId), isNull(aiAgents.archivedAt)))
      .orderBy(asc(users.name));
    return Promise.all(rows.map((r) => this.toAgent(r)));
  }

  async createAgent(
    workspaceId: string,
    userId: string,
    input: z.infer<typeof CreateAiAgentSchema>,
  ): Promise<AiAgent> {
    const role = await authorize(this.db, workspaceId, userId, 'session.start');
    // What an AI teammate may spend is the owner's call, like the workspace's limit.
    if (input.monthlyLimit !== null && !can(role, 'workspace.manageSettings'))
      throw forbidden('Only an owner can set what an AI teammate may spend');
    const taken = await this.db
      .select({ id: users.id })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          sql`lower(${users.name}) = lower(${input.name})`,
        ),
      );
    if (taken.length) throw conflict(`Someone in this workspace is already called ${input.name}`);
    const agent = await this.db.transaction(async (tx) => {
      const [u] = await tx.insert(users).values({ name: input.name, kind: 'agent' }).returning();
      // An editor, so it can take plan steps and stream its lane like anyone else.
      await tx.insert(workspaceMembers).values({ workspaceId, userId: u!.id, role: 'editor' });
      const [a] = await tx
        .insert(aiAgents)
        .values({
          userId: u!.id,
          workspaceId,
          createdBy: userId,
          model: input.model,
          effort: input.effort,
          mode: input.mode,
          instructions: input.instructions,
          role: input.role,
          monthlyLimit: input.monthlyLimit,
        })
        .returning();
      return { a: a!, name: u!.name };
    });
    this.out.sendWorkspace(workspaceId, { type: 'members', workspaceId });
    return this.toAgent(agent);
  }

  async updateAgent(
    agentId: string,
    userId: string,
    patch: z.infer<typeof UpdateAiAgentSchema>,
  ): Promise<AiAgent> {
    const row = await this.agentRow(agentId);
    const role = await authorize(this.db, row.a.workspaceId, userId, 'session.start');
    if (patch.monthlyLimit !== undefined && !can(role, 'workspace.manageSettings'))
      throw forbidden('Only an owner can change what an AI teammate may spend');
    const { name, ...rest } = patch;
    if (name && name !== row.name)
      await this.db.update(users).set({ name }).where(eq(users.id, agentId));
    if (Object.keys(rest).length)
      await this.db.update(aiAgents).set(rest).where(eq(aiAgents.userId, agentId));
    this.out.sendWorkspace(row.a.workspaceId, { type: 'members', workspaceId: row.a.workspaceId });
    return this.toAgent(await this.agentRow(agentId));
  }

  /** Retires an AI teammate: its history stays, it no longer takes work. */
  async archiveAgent(
    agentId: string,
    userId: string,
  ): Promise<{ workspaceId: string; name: string }> {
    const row = await this.agentRow(agentId);
    const role = await authorize(this.db, row.a.workspaceId, userId, 'session.start');
    if (role !== 'owner' && row.a.createdBy !== userId)
      throw forbidden('Only whoever added this AI teammate (or an owner) can retire it');
    await this.db
      .update(aiAgents)
      .set({ archivedAt: new Date() })
      .where(eq(aiAgents.userId, agentId));
    await this.db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, row.a.workspaceId),
          eq(workspaceMembers.userId, agentId),
        ),
      );
    this.out.sendWorkspace(row.a.workspaceId, { type: 'members', workspaceId: row.a.workspaceId });
    return { workspaceId: row.a.workspaceId, name: row.name };
  }

  /** The machine running an AI teammate reports the execution actually chosen for its task. */
  async updateExecution(
    sessionId: string,
    userId: string,
    agentId: string,
    execution: { harness: string; model: string },
  ): Promise<void> {
    const session = await this.sessions.row(sessionId);
    if (session.status !== 'active') throw conflict('This session has ended');
    const agent = await this.agentRow(agentId);
    if (agent.a.workspaceId !== session.workspaceId || agent.a.archivedAt)
      throw notFound('AI teammate not found');
    const [lane] = await this.db
      .select({ hostId: sessionParticipants.hostId, leftAt: sessionParticipants.leftAt })
      .from(sessionParticipants)
      .where(
        and(eq(sessionParticipants.sessionId, sessionId), eq(sessionParticipants.userId, agentId)),
      );
    if (!lane || lane.leftAt) throw notFound('AI teammate is not in this session');
    if (lane.hostId !== userId)
      throw forbidden('Only the machine running this AI teammate can report its execution');
    await this.db
      .update(sessionParticipants)
      .set({ harness: execution.harness, model: execution.model })
      .where(
        and(eq(sessionParticipants.sessionId, sessionId), eq(sessionParticipants.userId, agentId)),
      );
    await this.sessions.announce(sessionId);
  }

  /**
   * Puts an AI teammate in a session with its own lane, ready for work on the caller's machine
   * (on their key). Adding it starts no turn; anyone may steer or prompt it, and only that
   * machine streams its lane.
   */
  async addToSession(
    sessionId: string,
    userId: string,
    agentId: string,
    execution: { harness: string | null; model: string | null } = { harness: null, model: null },
  ): Promise<void> {
    const session = await this.sessions.row(sessionId);
    await authorize(this.db, session.workspaceId, userId, 'session.join');
    if (session.status !== 'active') throw conflict('This session has ended');
    const agent = await this.agentRow(agentId);
    if (agent.a.workspaceId !== session.workspaceId || agent.a.archivedAt)
      throw notFound('AI teammate not found');
    // The lane says which host-scoped execution the person adding it intends to use. The
    // account itself stays local to that machine; if none is configured yet, null is honest.
    const harness = execution.harness;
    const model = execution.model;
    await this.db
      .insert(sessionParticipants)
      .values({
        sessionId,
        userId: agentId,
        mode: 'join',
        harness,
        model,
        hostId: userId,
      })
      .onConflictDoUpdate({
        target: [sessionParticipants.sessionId, sessionParticipants.userId],
        set: { mode: 'join', harness, model, hostId: userId, leftAt: null },
      });
    await this.sessions.activity(
      session,
      userId,
      'agent_added',
      `${await this.sessions.nameOf(userId)} added ${agent.name} (AI) to the session`,
      `ready on ${await this.sessions.nameOf(userId)}'s machine and key; no work started`,
    );
    await this.sessions.announce(sessionId);
  }

  /**
   * Someone calls an AI teammate into a conversation with @. It joins the session if it isn't
   * in it (run by the caller's machine, as adding it would), and its answer may only go to the
   * caller's own lane or a comment thread of this session's workspace.
   */
  async callIn(sessionId: string, userId: string, mention: Mention): Promise<void> {
    const session = await this.sessions.row(sessionId);
    await authorize(this.db, session.workspaceId, userId, 'agent.steer');
    if (session.status !== 'active') throw conflict('This session has ended');
    const agent = await this.agentRow(mention.agentId);
    if (agent.a.workspaceId !== session.workspaceId || agent.a.archivedAt)
      throw notFound('AI teammate not found');
    if (mention.reply.kind === 'lane' && mention.reply.laneUserId !== userId)
      throw forbidden('A teammate answers in your own conversation');
    if (mention.reply.kind === 'comment') {
      const [thread] = await this.db
        .select({ workspaceId: comments.workspaceId })
        .from(comments)
        .where(eq(comments.id, mention.reply.commentId));
      if (thread?.workspaceId !== session.workspaceId) throw notFound('Comment not found');
    }
    const [lane] = await this.db
      .select({ leftAt: sessionParticipants.leftAt })
      .from(sessionParticipants)
      .where(
        and(
          eq(sessionParticipants.sessionId, sessionId),
          eq(sessionParticipants.userId, mention.agentId),
        ),
      );
    if (!lane || lane.leftAt) await this.addToSession(sessionId, userId, mention.agentId);
  }

  /**
   * The machine running a called-in teammate reports on the call: to the caller's conversation
   * (live), or, once done, as the teammate's reply in the comment thread. Only that machine may.
   */
  async answerCall(
    sessionId: string,
    userId: string,
    a: MentionAnswer,
    comment: (input: {
      workspaceId: string;
      agentId: string;
      sessionId: string;
      parentId: string;
      anchor: CommentAnchor;
      body: string;
    }) => Promise<unknown>,
  ): Promise<void> {
    const session = await this.sessions.row(sessionId);
    const [lane] = await this.db
      .select({ hostId: sessionParticipants.hostId, leftAt: sessionParticipants.leftAt })
      .from(sessionParticipants)
      .where(
        and(
          eq(sessionParticipants.sessionId, sessionId),
          eq(sessionParticipants.userId, a.agentId),
        ),
      );
    if (!lane || lane.hostId !== userId)
      throw forbidden('Only the machine running this AI teammate answers for it');
    if (!(await getRole(this.db, session.workspaceId, a.askerId)))
      throw notFound('Who called it in is not in this workspace');
    const name = await this.sessions.nameOf(a.agentId);
    const done = a.status !== 'working';
    if (a.reply.kind === 'lane') {
      if (a.reply.laneUserId !== a.askerId)
        throw badRequest('It answers in the caller’s conversation');
      this.out.sendUser(a.askerId, {
        type: 'teammate.reply',
        sessionId,
        agentId: a.agentId,
        name,
        requestId: a.requestId,
        status: a.status,
        text: a.text && redactText(a.text),
        asked: a.asked && redactText(a.asked),
      });
    } else if (done) {
      const [root] = await this.db
        .select({ workspaceId: comments.workspaceId, anchor: comments.anchor })
        .from(comments)
        .where(eq(comments.id, a.reply.commentId));
      if (root?.workspaceId !== session.workspaceId) throw notFound('Comment not found');
      const body =
        a.status === 'answered' || a.status === 'changed'
          ? (a.text ?? 'Done.')
          : a.status === 'failed'
            ? `I couldn't finish this${a.text ? `: ${a.text}` : '.'}`
            : 'Stopped before answering.';
      await comment({
        workspaceId: session.workspaceId,
        agentId: a.agentId,
        sessionId,
        parentId: a.reply.commentId,
        anchor: root.anchor as CommentAnchor,
        body: body.slice(0, 10_000),
      });
    }
    if ((a.status === 'answered' || a.status === 'changed') && a.text)
      this.push.emit({
        kind: 'message',
        sessionId,
        toUserId: a.askerId,
        fromName: name,
        messageKind: 'answer',
        text: a.text,
      });
  }

  async removeFromSession(sessionId: string, userId: string, agentId: string): Promise<void> {
    const session = await this.sessions.row(sessionId);
    await authorize(this.db, session.workspaceId, userId, 'session.join');
    await this.db
      .update(sessionParticipants)
      .set({ leftAt: new Date() })
      .where(
        and(eq(sessionParticipants.sessionId, sessionId), eq(sessionParticipants.userId, agentId)),
      );
    await this.sessions.announce(sessionId);
  }

  private monthStart(): Date {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }

  private async monthSpent(workspaceId: string): Promise<number> {
    const [sum] = await this.db
      .select({ total: sql<number>`coalesce(sum(${agentSpend.amount}), 0)` })
      .from(agentSpend)
      .where(
        and(eq(agentSpend.workspaceId, workspaceId), gte(agentSpend.createdAt, this.monthStart())),
      );
    return Number(sum?.total ?? 0);
  }

  private async agentMonthSpent(agentId: string): Promise<number> {
    const [sum] = await this.db
      .select({ total: sql<number>`coalesce(sum(${agentSpend.amount}), 0)` })
      .from(agentSpend)
      .where(and(eq(agentSpend.agentId, agentId), gte(agentSpend.createdAt, this.monthStart())));
    return Number(sum?.total ?? 0);
  }

  /** Why this AI teammate may not spend more this month (its own limit), or null. */
  private async agentOver(agentId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ limit: aiAgents.monthlyLimit, name: users.name })
      .from(aiAgents)
      .innerJoin(users, eq(users.id, aiAgents.userId))
      .where(eq(aiAgents.userId, agentId));
    if (row?.limit == null) return null;
    const spent = await this.agentMonthSpent(agentId);
    return spent >= row.limit
      ? `${row.name}'s monthly limit is reached (${usd(spent)} of ${usd(row.limit)})`
      : null;
  }

  /**
   * What an AI teammate's direct task (not a swarm's) cost, reported by the machine running it
   * as it goes; 0 only asks. It counts against the teammate's limit and the workspace's, and the
   * answer says when either is reached: the machine then stops the task.
   */
  async agentSpent(
    agentId: string,
    userId: string,
    input: z.infer<typeof AgentSpendSchema>,
  ): Promise<AgentSpendReply> {
    const row = await this.agentRow(agentId);
    await authorize(this.db, row.a.workspaceId, userId, 'session.start');
    const session = await this.sessions.row(input.sessionId);
    if (session.workspaceId !== row.a.workspaceId)
      throw badRequest('That session is not in this AI teammate’s workspace');
    if (input.amount > 0) {
      await this.db.insert(agentSpend).values({
        workspaceId: row.a.workspaceId,
        agentId,
        amount: input.amount,
      });
      await this.sessions.journal(session, {
        kind: 'cost',
        actorId: agentId,
        swarmId: null,
        stepId: null,
        summary: `${usd(input.amount)} spent`,
        data: { amount: input.amount },
      });
    }
    return {
      monthSpent: await this.agentMonthSpent(agentId),
      over: (await this.agentOver(agentId)) ?? (await this.monthOver(row.a.workspaceId)),
    };
  }

  /** Why the workspace's agents may not spend more this month, or null when they may. */
  private async monthOver(workspaceId: string): Promise<string | null> {
    const [ws] = await this.db
      .select({ limit: workspaces.agentMonthlyLimit })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (ws?.limit == null) return null;
    const spent = await this.monthSpent(workspaceId);
    return spent >= ws.limit
      ? `The workspace's monthly agent limit is reached (${usd(spent)} of ${usd(ws.limit)})`
      : null;
  }

  async spendStats(workspaceId: string, userId: string): Promise<AgentSpendStats> {
    await authorize(this.db, workspaceId, userId, 'session.view');
    const [ws] = await this.db
      .select({ limit: workspaces.agentMonthlyLimit })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    const costs = (
      await this.db
        .select({ spent: planSteps.spent })
        .from(planSteps)
        .innerJoin(sessionsTable, eq(sessionsTable.id, planSteps.sessionId))
        .where(
          and(
            eq(sessionsTable.workspaceId, workspaceId),
            inArray(planSteps.runState, ['done', 'failed']),
            sql`${planSteps.spent} > 0`,
          ),
        )
        .orderBy(desc(planSteps.updatedAt))
        .limit(200)
    )
      .map((r) => r.spent)
      .sort((x, y) => x - y);
    return {
      monthSpent: await this.monthSpent(workspaceId),
      monthLimit: ws?.limit ?? null,
      tasks: costs.length,
      perTask: costs.length
        ? {
            average: costs.reduce((sum, c) => sum + c, 0) / costs.length,
            p90: costs[Math.min(costs.length - 1, Math.floor(costs.length * 0.9))]!,
          }
        : null,
    };
  }

  // ---------- learning ----------

  private toLearning(row: LearningRow): Learning {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      kind: row.kind,
      ownerId: row.ownerId,
      text: this.enc.decrypt(row.textEnc),
      status: row.status,
      verified: row.verified,
      evidence: row.evidence,
      swarmId: row.swarmId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private sendLearning(learning: Learning): void {
    const message: ServerMessage = {
      type: 'learning',
      workspaceId: learning.workspaceId,
      learning,
    };
    // A preference is private: only its owner hears about it.
    if (learning.ownerId) this.out.sendUser(learning.ownerId, message);
    else this.out.sendWorkspace(learning.workspaceId, message);
  }

  /** Shared knowledge, and the caller's own preferences (nobody else's). */
  async listLearnings(workspaceId: string, userId: string): Promise<Learning[]> {
    await authorize(this.db, workspaceId, userId, 'memory.view');
    const rows = await this.db
      .select()
      .from(learnings)
      .where(
        and(
          eq(learnings.workspaceId, workspaceId),
          sql`${learnings.status} <> 'forgotten'`,
          or(isNull(learnings.ownerId), eq(learnings.ownerId, userId)),
        ),
      )
      .orderBy(desc(learnings.createdAt));
    return rows.map((r) => this.toLearning(r));
  }

  /**
   * Knowledge comes only from a checked task result and is shared at once; a preference is
   * the caller's, private and unverified until they accept it.
   */
  async learn(
    workspaceId: string,
    userId: string,
    input: z.infer<typeof CreateLearningSchema>,
  ): Promise<Learning> {
    await authorize(
      this.db,
      workspaceId,
      userId,
      input.kind === 'knowledge' ? 'memory.edit' : 'memory.view',
    );
    if (input.kind === 'knowledge' && (!input.verified || !input.evidence))
      throw badRequest('Knowledge comes from a task whose checks passed: say which');
    const [row] = await this.db
      .insert(learnings)
      .values({
        workspaceId,
        ownerId: input.kind === 'preference' ? userId : null,
        swarmId: input.swarmId,
        kind: input.kind,
        textEnc: this.enc.encrypt(redactText(input.text)),
        status: input.kind === 'knowledge' ? 'accepted' : 'suggested',
        verified: input.kind === 'knowledge',
        evidence: input.evidence ? redactText(input.evidence) : input.evidence,
        createdBy: userId,
      })
      .returning();
    const learning = this.toLearning(row!);
    this.sendLearning(learning);
    return learning;
  }

  /** Accept, correct or forget: a preference only by its owner, knowledge by any editor. */
  async updateLearning(
    id: string,
    userId: string,
    patch: z.infer<typeof UpdateLearningSchema>,
  ): Promise<Learning> {
    if (!isUuid(id)) throw notFound('Not found');
    const [row] = await this.db.select().from(learnings).where(eq(learnings.id, id));
    if (!row || (row.ownerId && row.ownerId !== userId)) throw notFound('Not found');
    if (!row.ownerId) await authorize(this.db, row.workspaceId, userId, 'memory.edit');
    const [updated] = await this.db
      .update(learnings)
      .set({
        ...(patch.text ? { textEnc: this.enc.encrypt(redactText(patch.text)) } : {}),
        ...(patch.status ? { status: patch.status } : {}),
        updatedAt: new Date(),
      })
      .where(eq(learnings.id, id))
      .returning();
    const learning = this.toLearning(updated!);
    this.sendLearning(learning);
    return learning;
  }
}
