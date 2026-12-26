import type { Session } from '@kovan/shared';

export type MachineRunStatus = {
  /** What the machine run is doing, in the person's words. */
  text:
    | 'waiting'
    | 'failed'
    | 'cancelled'
    | 'succeeded'
    | 'queued_offline'
    | 'offline'
    | 'cancelling'
    | 'stalled'
    | 'claimed'
    | 'running'
    | 'starting';
  error: string | null;
  canRetry: boolean;
  canCancel: boolean;
};

/**
 * What the phone shows for a session's machine run, mirroring the desktop: queued work on an
 * offline machine is normal (it starts when the machine wakes), while a stale lease on an
 * online machine means the harness itself is stuck. Retry and reassignment recover work whose
 * lease is not live; cancellation is for anything still open.
 */
export function machineRunStatus(session: Session): MachineRunStatus | null {
  if (!session.machine) return null;
  const run = session.machineRun;
  if (!run) return { text: 'waiting', error: null, canRetry: false, canCancel: false };

  const active = run.active && session.machineOnline !== false;
  let text: MachineRunStatus['text'];
  if (run.status === 'failed') text = 'failed';
  else if (run.status === 'cancelled') text = 'cancelled';
  else if (run.status === 'succeeded') text = 'succeeded';
  else if (session.machineOnline === false)
    text = run.status === 'queued' ? 'queued_offline' : 'offline';
  else if (run.cancellationRequestedAt) text = 'cancelling';
  else if ((run.status === 'running' || run.status === 'claimed') && !run.active) text = 'stalled';
  else if (run.status === 'running') text = 'running';
  else if (run.status === 'claimed') text = 'claimed';
  else text = 'starting';

  const canRetry =
    run.status !== 'succeeded' &&
    !active &&
    (run.status !== 'queued' || session.machineOnline === false);
  const canCancel =
    ['queued', 'claimed', 'running'].includes(run.status) && !run.cancellationRequestedAt;
  return { text, error: run.error ?? null, canRetry, canCancel };
}
