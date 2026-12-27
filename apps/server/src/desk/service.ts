import { randomUUID } from 'node:crypto';
import type { DeskAction, DeskRequest, ServerMessage } from '@kovan/shared';
import { and, eq } from 'drizzle-orm';
import { authorize } from '../authz.js';
import type { Db } from '../db/client.js';
import { handoffs, sessionParticipants } from '../db/schema.js';
import { badRequest, conflict, notFound } from '../errors.js';
import type { SessionService } from '../sessions/service.js';

/** How long a desktop has to say it will do the work, and then to do it. */
const CLAIM_MS = 15_000;
const WORK_MS = 5 * 60_000;

export interface DeskOut {
  isOnline(userId: string): boolean;
  sendMachines(userId: string, message: ServerMessage): void;
  sendUser(userId: string, message: ServerMessage): void;
}

interface Pending {
  request: DeskRequest;
  userId: string;
  claimedBy: string | null;
  timer: NodeJS.Timeout;
}

/**
 * Work asked for on a phone that only a desktop can do. The request goes to the person's own
 * machines; the first that can do it claims it (so two desktops don't both act), does it through
 * the usual endpoints (which check everything again) and reports back. Nothing is stored: a
 * request lives only while one of their desktops is connected to this server.
 */
export class DeskService {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly db: Db,
    private readonly out: DeskOut,
    private readonly sessions: SessionService,
  ) {}

  /** The same checks the real endpoint makes, so the phone hears no at once instead of later. */
  private async check(userId: string, action: DeskAction): Promise<void> {
    switch (action.kind) {
      case 'takeover': {
        const row = await this.sessions.visible(action.sessionId, userId);
        await authorize(this.db, row.workspaceId, userId, 'agent.takeover');
        if (row.status !== 'active') throw conflict('This task is no longer running');
        if (action.laneUserId === userId) throw badRequest("That's your own lane");
        return;
      }
      case 'handoff': {
        const row = await this.sessions.visible(action.sessionId, userId);
        await authorize(this.db, row.workspaceId, userId, 'session.join');
        if (row.status !== 'active') throw conflict('This task is no longer running');
        const [lane] = await this.db
          .select({ mode: sessionParticipants.mode })
          .from(sessionParticipants)
          .where(
            and(
              eq(sessionParticipants.sessionId, action.sessionId),
              eq(sessionParticipants.userId, userId),
            ),
          );
        if (lane?.mode !== 'join') throw badRequest("You don't have a lane in this task");
        if (action.toUserId === userId) throw badRequest("That's you");
        return;
      }
      case 'continue': {
        const [h] = await this.db.select().from(handoffs).where(eq(handoffs.id, action.handoffId));
        if (!h || h.toUserId !== userId || h.sessionId !== action.sessionId)
          throw notFound('Handoff not found');
        await this.sessions.visible(h.sessionId, userId);
        if (h.status !== 'ready') throw conflict(`This handoff is ${h.status}`);
        return;
      }
      case 'prompt': {
        const row = await this.sessions.visible(action.sessionId, userId);
        await authorize(this.db, row.workspaceId, userId, 'session.join');
        if (row.status !== 'active') throw conflict('This task is no longer running');
        return;
      }
    }
  }

  /** Whether Kovan is open on one of the person's computers (a phone doesn't count). */
  desktopOnline(userId: string): boolean {
    return this.out.isOnline(userId);
  }

  async ask(userId: string, action: DeskAction): Promise<DeskRequest> {
    await this.check(userId, action);
    const request: DeskRequest = {
      id: randomUUID(),
      action,
      createdAt: new Date().toISOString(),
    };
    if (!this.out.isOnline(userId))
      throw conflict('Your computer is offline. Open Kovan on your desktop and try again.');
    const timer = setTimeout(
      () =>
        this.finish(
          request.id,
          false,
          'None of your computers took it: open this workspace in Kovan on your desktop.',
        ),
      CLAIM_MS,
    );
    timer.unref();
    this.pending.set(request.id, { request, userId, claimedBy: null, timer });
    this.out.sendMachines(userId, { type: 'desk', request });
    return request;
  }

  /** A desktop takes the request; the first one wins. */
  claim(id: string, userId: string, machineId: string): void {
    const p = this.pending.get(id);
    if (!p || p.userId !== userId) throw notFound('Request not found');
    if (p.claimedBy) throw conflict('Another of your computers took it');
    p.claimedBy = machineId;
    clearTimeout(p.timer);
    p.timer = setTimeout(
      () => this.finish(id, false, 'Your computer did not finish it in time.'),
      WORK_MS,
    );
    p.timer.unref();
  }

  done(id: string, userId: string, machineId: string, ok: boolean, message: string): void {
    const p = this.pending.get(id);
    if (!p || p.userId !== userId) throw notFound('Request not found');
    if (p.claimedBy !== machineId) throw conflict('Claim it first');
    this.finish(id, ok, message);
  }

  private finish(id: string, ok: boolean, message: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    this.out.sendUser(p.userId, { type: 'desk.done', id, ok, message });
  }

  close(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}
