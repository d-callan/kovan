import type { Session } from '@kovan/shared';
import { describe, expect, it } from 'vitest';
import { machineRunStatus } from './machineRun';

const session = (over: Record<string, unknown>): Session =>
  ({ machine: { id: 'm1', name: 'pi' }, machineOnline: true, ...over }) as unknown as Session;

const run = (over: Record<string, unknown>) => ({
  id: 'r1',
  sessionId: 's1',
  machineId: 'm1',
  instructions: 'x',
  harness: null,
  model: null,
  attempt: 1,
  processId: null,
  endReason: null,
  error: null,
  active: true,
  cancellationRequestedAt: null,
  ...over,
});

describe('machineRunStatus', () => {
  it('is nothing without a machine', () => {
    expect(machineRunStatus({ machine: null } as unknown as Session)).toBeNull();
  });

  it('treats queued work on an offline machine as normal queueing, recoverable by moving it', () => {
    const s = machineRunStatus(
      session({ machineOnline: false, machineRun: run({ status: 'queued', active: false }) }),
    );
    expect(s).toMatchObject({ text: 'queued_offline', canRetry: true, canCancel: true });
  });

  it('does not offer recovery for live running work, but offers cancellation', () => {
    const s = machineRunStatus(session({ machineRun: run({ status: 'running' }) }));
    expect(s).toMatchObject({ text: 'running', canRetry: false, canCancel: true });
  });

  it('calls a stale lease on an online machine stalled and recoverable', () => {
    const s = machineRunStatus(session({ machineRun: run({ status: 'running', active: false }) }));
    expect(s).toMatchObject({ text: 'stalled', canRetry: true });
  });

  it('ends are final: succeeded cannot be retried or cancelled, failed can be retried', () => {
    expect(
      machineRunStatus(session({ machineRun: run({ status: 'succeeded', active: false }) })),
    ).toMatchObject({ text: 'succeeded', canRetry: false, canCancel: false });
    expect(
      machineRunStatus(
        session({ machineRun: run({ status: 'failed', active: false, error: 'boom' }) }),
      ),
    ).toMatchObject({ text: 'failed', error: 'boom', canRetry: true, canCancel: false });
  });

  it('treats offline claimed or running work as an offline machine problem', () => {
    const s = machineRunStatus(
      session({ machineOnline: false, machineRun: run({ status: 'running', active: false }) }),
    );
    expect(s).toMatchObject({ text: 'offline', canRetry: true, canCancel: true });
  });
});
