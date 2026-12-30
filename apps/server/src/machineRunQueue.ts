import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { machineRunQueue, machineRuns } from './db/schema.js';

const OPEN = ['queued', 'claimed', 'running'] as const;
const lockKey = (taskId: string) => `machine-run-queue:${taskId}`;

/**
 * Mentions for one continuous planning presence are FIFO work, not replacement instructions.
 * This helper atomically starts the first run or appends behind the open run. A backlog without
 * an open run can exist after a restart/crash between close and promotion; in that case the new
 * mention joins the backlog and the oldest item is promoted first.
 */
export async function enqueueOrStartMachineRun(
  db: Db,
  input: {
    taskId: string;
    instructions: string;
    agentUserId: string;
    harness?: string | null;
    model?: string | null;
    chooseMachine: () => Promise<string>;
  },
): Promise<'started' | 'queued' | 'promoting_backlog'> {
  const outcome = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey(input.taskId)}))`);
    const [open] = await tx
      .select({ machineId: machineRuns.machineId })
      .from(machineRuns)
      .where(and(eq(machineRuns.taskId, input.taskId), inArray(machineRuns.status, OPEN)))
      .limit(1);
    if (open) {
      await tx.insert(machineRunQueue).values({
        taskId: input.taskId,
        machineId: open.machineId,
        instructions: input.instructions,
        harness: input.harness ?? null,
        model: input.model ?? null,
        agentUserId: input.agentUserId,
      });
      return 'queued' as const;
    }

    const [backlog] = await tx
      .select({ machineId: machineRunQueue.machineId })
      .from(machineRunQueue)
      .where(eq(machineRunQueue.taskId, input.taskId))
      .orderBy(asc(machineRunQueue.position))
      .limit(1);
    if (backlog) {
      await tx.insert(machineRunQueue).values({
        taskId: input.taskId,
        machineId: backlog.machineId,
        instructions: input.instructions,
        harness: input.harness ?? null,
        model: input.model ?? null,
        agentUserId: input.agentUserId,
      });
      return 'promoting_backlog' as const;
    }

    const machineId = await input.chooseMachine();
    await tx.insert(machineRuns).values({
      taskId: input.taskId,
      machineId,
      instructions: input.instructions,
      harness: input.harness ?? null,
      model: input.model ?? null,
      agentUserId: input.agentUserId,
    });
    return 'started' as const;
  });
  if (outcome === 'promoting_backlog') await promoteQueuedMachineRun(db, input.taskId);
  return outcome;
}

/** Promotes the oldest queued mention when its continuous presence has no open execution lease. */
export async function promoteQueuedMachineRun(db: Db, taskId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey(taskId)}))`);
    const [open] = await tx
      .select({ id: machineRuns.id })
      .from(machineRuns)
      .where(and(eq(machineRuns.taskId, taskId), inArray(machineRuns.status, OPEN)))
      .limit(1);
    if (open) return;
    const [next] = await tx
      .select()
      .from(machineRunQueue)
      .where(eq(machineRunQueue.taskId, taskId))
      .orderBy(asc(machineRunQueue.position))
      .limit(1);
    if (!next) return;
    await tx.insert(machineRuns).values({
      taskId: next.taskId,
      machineId: next.machineId,
      instructions: next.instructions,
      harness: next.harness,
      model: next.model,
      agentUserId: next.agentUserId,
    });
    await tx.delete(machineRunQueue).where(eq(machineRunQueue.id, next.id));
  });
}

/** Explicit cancellation/end of the continuous presence also abandons its unstarted mentions. */
export async function clearQueuedMachineRuns(db: Db, taskId: string): Promise<void> {
  await db.delete(machineRunQueue).where(eq(machineRunQueue.taskId, taskId));
}
