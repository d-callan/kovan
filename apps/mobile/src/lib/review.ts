import type { Comment, Task, TaskChanges } from '@kovan/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLive } from './live';
import { upsertComment } from './reviewData';
import { useSession } from './session';

export { laneSpend, onCode, upsertComment } from './reviewData';

export interface Changes {
  /** Each machine's view, newest first; for an ended session, its one final diff. */
  views: TaskChanges[];
  loaded: boolean;
  error: string | null;
}

/**
 * A session's changes as the machines working in it last sent them: re-read whenever one says
 * it has a newer view. An ended session shows its final diff.
 */
export function useChanges(session: Task): Changes & { reload(): Promise<void> } {
  const { api } = useSession();
  const { listen } = useLive();
  const [state, setState] = useState<Changes>({ views: [], loaded: false, error: null });
  const ended = session.status === 'ended';
  const id = session.id;

  const reload = useCallback(async () => {
    try {
      const views = ended
        ? await api<{ diff: string | null }>('GET', `/api/tasks/${id}/diff`).then((r) =>
            r.diff ? [{ userId: '', userName: '', diff: r.diff, commit: null, updatedAt: '' }] : [],
          )
        : (await api<{ changes: TaskChanges[] }>('GET', `/api/tasks/${id}/changes`)).changes;
      setState({ views, loaded: true, error: null });
    } catch (e) {
      setState((s) => ({ ...s, loaded: true, error: e instanceof Error ? e.message : String(e) }));
    }
  }, [api, ended, id]);

  // Views arrive in bursts while agents work: one read covers a burst.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    void reload();
    const stop = listen((m) => {
      if (m.type !== 'task.changes' || m.taskId !== id) return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void reload(), 400);
    });
    return () => {
      stop();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [id, listen, reload]);

  return { ...state, reload };
}

/** The session's comments, live: the desktop's and everyone's phones' alike. */
export function useComments(workspaceId: string, taskId: string) {
  const { api } = useSession();
  const { listen } = useLive();
  const [comments, setComments] = useState<Comment[]>([]);
  useEffect(() => {
    let gone = false;
    void api<{ comments: Comment[] }>(
      'GET',
      `/api/workspaces/${workspaceId}/comments?taskId=${taskId}`,
    )
      .then((r) => !gone && setComments(r.comments))
      .catch(() => undefined);
    const stop = listen((m) => {
      if (m.type === 'comment' && m.comment.taskId === taskId)
        setComments((list) => upsertComment(list, m.comment));
    });
    return () => {
      gone = true;
      stop();
    };
  }, [api, listen, taskId, workspaceId]);
  const add = useCallback(
    (comment: Comment) => setComments((list) => upsertComment(list, comment)),
    [],
  );
  return { comments, add };
}
