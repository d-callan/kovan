import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { createDb, runMigrations } from './db/client.js';

const ADMIN_URL = process.env['TEST_DATABASE_URL'] ?? 'postgres://kovan:kovan@localhost:5433/kovan';
const MIGRATIONS = join(import.meta.dirname, '../drizzle');

function migrations() {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as {
    entries: { idx: number; tag: string; when: number }[];
  };
  return journal.entries.map((entry) => ({
    ...entry,
    hash: createHash('sha256')
      .update(readFileSync(join(MIGRATIONS, `${entry.tag}.sql`), 'utf8'))
      .digest('hex'),
  }));
}

it('repairs migration metadata timestamps before deciding which migrations to apply', async () => {
  const name = `kovan_migration_test_${randomBytes(6).toString('hex')}`;
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const { db, sql } = createDb(url.toString());
  try {
    await runMigrations(db, sql);

    const all = migrations();
    const legacyBase = 1_760_000_000_000;
    for (const migration of all.filter((m) => m.idx >= 56)) {
      await sql`update drizzle.__drizzle_migrations set created_at = ${legacyBase + migration.idx * 1000} where hash = ${migration.hash}`;
    }
    const [before] = await sql<{ max: string | number }[]>`
        select max(created_at) as max from drizzle.__drizzle_migrations
      `;
    expect(Number(before!.max)).toBe(all.find((m) => m.idx === 55)!.when);

    await runMigrations(db, sql);

    const rows = await sql<{ created_at: string | number }[]>`
        select created_at from drizzle.__drizzle_migrations order by created_at
      `;
    const timestamps = rows.map((row) => Number(row.created_at));
    expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));
    expect(timestamps.at(-1)).toBe(all.at(-1)!.when);
    expect(new Set(timestamps).size).toBe(timestamps.length);
  } finally {
    await sql.end();
    await admin.unsafe(`drop database if exists ${name} with (force)`);
    await admin.end();
  }
}, 30_000);
