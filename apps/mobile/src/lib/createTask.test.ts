import type { Session } from '@kovan/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { createTaskFromPhone } from './createTask';

type Call = { method: string; path: string; body?: unknown };

const session = (machine: Session['machine'] = null) =>
  ({ id: 's-1', machine }) as unknown as Session;

function apiReturning(answer: Session, calls: Call[]) {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    return { session: answer } as T;
  };
}

describe('creating a task from the phone', () => {
  it('creates quiet work ready, without pretending execution started', async () => {
    const calls: Call[] = [];
    const prompt = vi.fn().mockResolvedValue(true);
    const created = await createTaskFromPhone({
      api: apiReturning(session(), calls),
      workspaceId: 'w-1',
      title: 'Tidy the lobby',
      branch: 'kovan/tidy-the-lobby',
      projectId: 'p-1',
      instructions: '',
      promptOnDesktop: prompt,
    });

    expect(created.id).toBe('s-1');
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/workspaces/w-1/sessions',
        body: {
          title: 'Tidy the lobby',
          branch: 'kovan/tidy-the-lobby',
          projectId: 'p-1',
          taskState: 'ready',
        },
      },
    ]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('asks for a machine as active work when first instructions are present', async () => {
    const calls: Call[] = [];
    const machine = { id: 'm-1', name: 'Builder' };
    const prompt = vi.fn().mockResolvedValue(true);
    await createTaskFromPhone({
      api: apiReturning(session(machine), calls),
      workspaceId: 'w-1',
      title: 'Tidy the lobby',
      branch: 'kovan/tidy-the-lobby',
      projectId: 'p-1',
      instructions: 'Clean it up',
      promptOnDesktop: prompt,
    });

    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/workspaces/w-1/sessions',
        body: {
          title: 'Tidy the lobby',
          branch: 'kovan/tidy-the-lobby',
          projectId: 'p-1',
          machine: 'auto',
          instructions: 'Clean it up',
          taskState: 'active',
        },
      },
    ]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('falls back to a ready task and desktop pickup when no machine has capacity', async () => {
    const calls: Call[] = [];
    let first = true;
    const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      if (first) {
        first = false;
        throw new ApiError(409, 'machine_unavailable', 'No machine has capacity');
      }
      return { session: session() } as T;
    };
    const prompt = vi.fn().mockResolvedValue(true);
    await createTaskFromPhone({
      api,
      workspaceId: 'w-1',
      title: 'Tidy the lobby',
      branch: 'kovan/tidy-the-lobby',
      projectId: 'p-1',
      instructions: 'Clean it up',
      promptOnDesktop: prompt,
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toMatchObject({ taskState: 'ready' });
    expect(prompt).toHaveBeenCalledWith('s-1', 'Clean it up');
  });

  it('does not turn an unexpected creation conflict into a second task', async () => {
    const calls: Call[] = [];
    const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      throw new ApiError(409, 'conflict', 'Something else is wrong');
    };
    await expect(
      createTaskFromPhone({
        api,
        workspaceId: 'w-1',
        title: 'Tidy the lobby',
        branch: 'kovan/tidy-the-lobby',
        projectId: 'p-1',
        instructions: 'Clean it up',
      }),
    ).rejects.toThrow('Something else is wrong');
    expect(calls).toHaveLength(1);
  });
});
