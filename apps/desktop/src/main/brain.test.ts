import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ available: true }));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => storage.available,
    encryptString: (s: string) => Buffer.from(`enc:${s}`),
    decryptString: (b: Buffer) => b.toString().replace(/^enc:/, ''),
  },
  shell: { openExternal: vi.fn() },
}));

const { BrainClient } = await import('./brain.js');

type BrainInternals = {
  connect(): void;
  refreshUser(): Promise<null>;
  saveToken(token: string | null): Promise<void>;
  resubscribe(): Promise<void>;
  request<T>(method: string, url: string): Promise<T>;
  send(message: object): void;
};

const internals = (client: InstanceType<typeof BrainClient>) => client as unknown as BrainInternals;

function brain(dir: string, allowDevTokenFile: boolean): InstanceType<typeof BrainClient> {
  const client = new BrainClient(
    'http://localhost:4807',
    dir,
    { user: () => {}, connection: () => {}, message: () => {} },
    'test',
    allowDevTokenFile,
  );
  internals(client).connect = () => {};
  internals(client).refreshUser = async () => null;
  return client;
}

describe('BrainClient token storage', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kovan-brain-'));
    storage.available = true;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('moves a development token into the OS keychain store when encryption is available', async () => {
    await writeFile(join(dir, 'session.dev-token'), 'kvn_dev-token');
    const client = brain(dir, true);
    await client.init();
    expect(client.status().signedIn).toBe(true);
    expect((await readFile(join(dir, 'session.bin'))).toString()).toBe('enc:kvn_dev-token');
    await expect(readFile(join(dir, 'session.dev-token'), 'utf8')).rejects.toThrow();
  });

  it('keeps a localhost development token in a user-only file when OS encryption is unavailable', async () => {
    storage.available = false;
    const client = brain(dir, true);
    await internals(client).saveToken('kvn_dev-token');
    expect(await readFile(join(dir, 'session.dev-token'), 'utf8')).toBe('kvn_dev-token');

    const again = brain(dir, true);
    await again.init();
    expect(again.status().signedIn).toBe(true);
  });

  it('does not write a plain development token outside localhost development', async () => {
    storage.available = false;
    const client = brain(dir, false);
    await internals(client).saveToken('kvn_dev-token');
    await expect(readFile(join(dir, 'session.dev-token'), 'utf8')).rejects.toThrow();
  });
});

describe('BrainClient realtime subscriptions', () => {
  it('follows project-containing workspaces alongside legacy workspace memberships', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kovan-brain-'));
    try {
      const client = brain(dir, true);
      const api = internals(client);
      api.request = async <T>(method: string, url: string): Promise<T> => {
        expect(method).toBe('GET');
        if (url === '/api/workspaces') return { workspaces: [{ id: 'legacy-workspace' }] } as T;
        if (url === '/api/me')
          return {
            user: { id: 'u1' },
            orgs: [{ id: 'org1', name: 'Lab', role: 'collaborator' }],
          } as T;
        if (url === '/api/orgs/org1/projects')
          return { projects: [{ workspaceId: 'project-workspace' }] } as T;
        throw new Error(`Unexpected request ${url}`);
      };
      const sent: object[] = [];
      api.send = (message) => sent.push(message);

      await api.resubscribe();

      const subscriptions = sent
        .filter((m): m is { type: 'subscribe'; workspaceId: string } =>
          Boolean((m as { type?: string }).type === 'subscribe'),
        )
        .map((m) => m.workspaceId);
      expect(subscriptions).toEqual(['legacy-workspace', 'project-workspace']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
