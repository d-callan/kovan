import type { Session } from '@kovan/shared';
import { ApiError } from './api';

type Api = <T>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
) => Promise<T>;

/**
 * Creates a task from the phone. Work without first instructions is only ready: execution has
 * not started merely because the card exists. With instructions, a registered machine is the
 * first choice; older desktops that only listen for desk work remain the fallback.
 */
export async function createTaskFromPhone(input: {
  api: Api;
  workspaceId: string;
  title: string;
  branch: string;
  projectId: string | null;
  instructions: string;
  promptOnDesktop?: (sessionId: string, text: string) => Promise<unknown>;
}): Promise<Session> {
  const { api, workspaceId, title, branch, projectId, instructions } = input;
  const path = `/api/workspaces/${workspaceId}/sessions`;
  const ready = () =>
    api<{ session: Session }>('POST', path, {
      title,
      branch,
      projectId,
      // Until execution genuinely starts, the task is ready rather than active.
      taskState: 'ready',
    }).then((r) => r.session);
  let session: Session;
  try {
    session = instructions
      ? (
          await api<{ session: Session }>('POST', path, {
            title,
            branch,
            projectId,
            machine: 'auto',
            instructions,
            taskState: 'active',
          })
        ).session
      : await ready();
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'machine_unavailable') throw error;
    session = await ready();
  }
  if (instructions && !session.machine && input.promptOnDesktop)
    await input.promptOnDesktop(session.id, instructions);
  return session;
}
