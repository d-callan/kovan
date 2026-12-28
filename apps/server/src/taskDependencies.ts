import { eq } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { tasks as sessions, taskDependencies } from './db/schema.js';
import { dependenciesUnfinished } from './errors.js';

export async function unfinishedTaskDependencies(
  db: Db,
  taskId: string,
): Promise<{ id: string; title: string }[]> {
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      taskState: sessions.taskState,
    })
    .from(taskDependencies)
    .innerJoin(sessions, eq(sessions.id, taskDependencies.dependsOnTaskId))
    .where(eq(taskDependencies.taskId, taskId));
  return rows
    .filter((row) => row.taskState !== 'done' && row.taskState !== 'archived')
    .map(({ id, title }) => ({ id, title }));
}

/**
 * Returns the dependencies still blocking activation. Unless the person explicitly overrides
 * them, unfinished blockers are the machine-readable conflict the activation endpoints return.
 */
export async function requireTaskDependenciesFinished(
  db: Db,
  taskId: string,
  override = false,
): Promise<{ id: string; title: string }[]> {
  const unfinished = await unfinishedTaskDependencies(db, taskId);
  if (unfinished.length === 0 || override) return unfinished;
  const titles = unfinished.map((task) => `“${task.title}”`).join(', ');
  throw dependenciesUnfinished(
    `This task cannot start until every dependency finishes or is archived: ${titles}. Starting anyway must be an explicit dependency override.`,
  );
}
