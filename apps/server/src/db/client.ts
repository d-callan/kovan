import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import * as schema from './schema.js';

export type Db = ReturnType<typeof createDb>['db'];

export function createDb(url: string) {
  const sql = postgres(url, { max: 10, onnotice: () => {} });
  const db = drizzle(sql, { schema });
  return { db, sql };
}

type SqlClient = ReturnType<typeof postgres>;

function migrationMetadata(folder: string) {
  const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string; when: number }[];
  };
  return journal.entries.map((entry) => {
    const query = readFileSync(join(folder, `${entry.tag}.sql`), 'utf8');
    return {
      when: entry.when,
      hash: createHash('sha256').update(query).digest('hex'),
    };
  });
}

async function normalizeMigrationMetadata(client: SqlClient, folder: string): Promise<void> {
  await client`create schema if not exists drizzle`;
  await client`
    create table if not exists drizzle.__drizzle_migrations (
      id serial primary key,
      hash text not null,
      created_at bigint
    )
  `;
  const rows = await client<{ hash: string; created_at: number | string }[]>`
    select hash, created_at from drizzle.__drizzle_migrations
  `;
  const byHash = new Map(
    migrationMetadata(folder).map((migration) => [migration.hash, migration.when]),
  );
  for (const row of rows) {
    const expected = byHash.get(row.hash);
    if (expected !== undefined && Number(row.created_at) !== expected)
      await client`update drizzle.__drizzle_migrations set created_at = ${expected} where hash = ${row.hash}`;
  }
}

export async function runMigrations(db: Db, client?: SqlClient): Promise<void> {
  const folder = join(import.meta.dirname, '../../drizzle');
  if (client) await normalizeMigrationMetadata(client, folder);
  await migrate(db, { migrationsFolder: folder });
}
