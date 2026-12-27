import { eq } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { sessions, taskDependencies } from './db/schema.js';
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

export async function requireTaskDependenciesFinished(db: Db, taskId: string): Promise<void> {
  const unfinished = await unfinishedTaskDependencies(db, taskId);
  if (unfinished.length === 0) return;
  const titles = unfinished.map((task) => `“${task.title}”`).join(', ');
  throw dependenciesUnfinished(
    `This task cannot start until every dependency finishes or is archived: ${titles}.`,
  );
}
