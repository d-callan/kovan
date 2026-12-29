import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { persistentConnectorInstanceId } from './connectorInstanceId.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kovan-connector-instance-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('persistent connector instance identity', () => {
  it('creates one random id and reuses it across restarts', async () => {
    const first = await persistentConnectorInstanceId(dir);
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    expect((await readFile(join(dir, 'connector-instance-id'), 'utf8')).trim()).toBe(first);
    expect(await persistentConnectorInstanceId(dir)).toBe(first);
  });

  it('shares one id when two first launches race', async () => {
    const [a, b] = await Promise.all([
      persistentConnectorInstanceId(dir),
      persistentConnectorInstanceId(dir),
    ]);
    expect(a).toBe(b);
  });
});
