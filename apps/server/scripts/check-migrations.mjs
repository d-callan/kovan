import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const drizzleDir = join(root, 'drizzle');
const metaDir = join(drizzleDir, 'meta');
const journalPath = join(metaDir, '_journal.json');
const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
const entries = journal.entries;
const fail = (message) => {
  throw new Error(`migration check: ${message}`);
};

if (!Array.isArray(entries) || entries.length === 0) fail('journal has no entries');

const sqlFiles = readdirSync(drizzleDir)
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .sort();
const snapshotFiles = readdirSync(metaDir)
  .filter((f) => /^\d{4}_snapshot\.json$/.test(f))
  .sort();
const sqlTags = new Set(sqlFiles.map((f) => f.replace(/\.sql$/, '')));
const snapshotIndexes = new Set(snapshotFiles.map((f) => Number(f.slice(0, 4))));

let previousWhen = -1;
for (const [position, entry] of entries.entries()) {
  if (entry.idx !== position)
    fail(`journal idx ${entry.idx} is not contiguous at position ${position}`);
  if (!sqlTags.has(entry.tag)) fail(`${entry.tag}.sql is missing`);
  if (Number(entry.tag.slice(0, 4)) !== entry.idx)
    fail(`${entry.tag} does not match journal idx ${entry.idx}`);
  if (!(entry.when > previousWhen)) {
    fail(
      `${entry.tag} timestamp ${entry.when} is not strictly greater than the previous journal timestamp`,
    );
  }
  previousWhen = entry.when;
}

for (const tag of sqlTags) {
  if (!entries.some((entry) => entry.tag === tag)) fail(`${tag}.sql is not in the journal`);
}

const entryIndexes = new Set(entries.map((entry) => entry.idx));
for (const index of snapshotIndexes) {
  if (!entryIndexes.has(index))
    fail(`${String(index).padStart(4, '0')}_snapshot.json has no journal entry`);
}

// Snapshots 0052-0063 predate enforced migration discipline and are grandfathered. The latest
// migration must always carry the schema snapshot that future drizzle-kit diffs start from.
for (const entry of entries) {
  const needsSnapshot = entry.idx <= 51 || entry.idx >= 64;
  if (needsSnapshot && !snapshotIndexes.has(entry.idx)) {
    fail(`${entry.tag} is missing meta/${String(entry.idx).padStart(4, '0')}_snapshot.json`);
  }
}

// Reset-style data destruction is forbidden in new migrations. Ordinary destructive schema
// changes, when truly necessary, must be explicitly marked for review in the migration SQL.
for (const entry of entries.filter((e) => e.idx > 64)) {
  const sql = readFileSync(join(drizzleDir, `${entry.tag}.sql`), 'utf8');
  const lower = sql.toLowerCase();
  if (/\bdrop\s+(database|schema)\b/.test(lower) || /\btruncate\b/.test(lower)) {
    fail(`${entry.tag} contains reset-style destructive SQL`);
  }
  if (/\bdelete\s+from\s+[\w".]+\s*;/.test(lower)) {
    fail(`${entry.tag} contains an unscoped delete`);
  }
  const reviewed = sql.includes('-- destructive-change: reviewed');
  if ((/\bdrop\s+table\b/.test(lower) || /\bdrop\s+column\b/.test(lower)) && !reviewed) {
    fail(`${entry.tag} drops data without '-- destructive-change: reviewed'`);
  }
}

// Schema drift check: run drizzle-kit against a throwaway copy. A correct tree produces no new
// migration; drift either creates files or makes generation fail, and never touches the real tree.
const scratch = mkdtempSync(join(tmpdir(), 'kovan-migration-check-'));
try {
  mkdirSync(join(scratch, 'src', 'db'), { recursive: true });
  cpSync(join(root, 'drizzle.config.ts'), join(scratch, 'drizzle.config.ts'));
  cpSync(join(root, 'src', 'db', 'schema.ts'), join(scratch, 'src', 'db', 'schema.ts'));
  cpSync(drizzleDir, join(scratch, 'drizzle'), { recursive: true });
  const beforeSql = readdirSync(join(scratch, 'drizzle')).filter((f) => f.endsWith('.sql')).length;
  const beforeJournal = readFileSync(join(scratch, 'drizzle', 'meta', '_journal.json'), 'utf8');
  const kit = join(root, 'node_modules', '.bin', 'drizzle-kit');
  if (!existsSync(kit))
    fail('node_modules/.bin/drizzle-kit is missing; install dependencies first');
  let output = '';
  try {
    output = execFileSync(kit, ['generate', '--name', '__drift_check'], {
      cwd: scratch,
      encoding: 'utf8',
      input: '',
      timeout: 30_000,
    });
  } catch (error) {
    const text = `${error.stdout ?? ''}${error.stderr ?? ''}${error.message}`;
    fail(`drizzle-kit generate could not validate the current schema:\n${text.trim()}`);
  }
  const afterSql = readdirSync(join(scratch, 'drizzle')).filter((f) => f.endsWith('.sql')).length;
  const afterJournal = readFileSync(join(scratch, 'drizzle', 'meta', '_journal.json'), 'utf8');
  if (
    afterSql !== beforeSql ||
    afterJournal !== beforeJournal ||
    !output.includes('No schema changes')
  ) {
    fail('schema.ts differs from the latest migration snapshot; generate and commit the migration');
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`migration check passed for ${entries.length} migrations`);
