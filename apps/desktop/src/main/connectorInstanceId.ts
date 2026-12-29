import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function persistentConnectorInstanceId(userDataDir: string): Promise<string> {
  const file = join(userDataDir, 'connector-instance-id');
  const existing = (await readFile(file, 'utf8').catch(() => '')).trim();
  if (ID.test(existing)) return existing;
  const id = randomUUID();
  await mkdir(userDataDir, { recursive: true });
  try {
    await writeFile(file, id, { mode: 0o600, flag: 'wx' });
    return id;
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error;
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    const concurrent = (await readFile(file, 'utf8').catch(() => '')).trim();
    if (ID.test(concurrent)) return concurrent;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await writeFile(file, id, { mode: 0o600 });
  return id;
}
