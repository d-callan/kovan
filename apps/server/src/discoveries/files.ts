import { createHash } from 'node:crypto';
import { asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  discoveries,
  discoveryDecisions,
  discoveryExperimentArtifacts,
  discoveryExperimentProposals,
  discoveryExperimentRuns,
  discoveryMessages,
  discoveryNoteRevisions,
  discoveryParticipants,
  discoveryQuestions,
  machines,
  users,
  workspaces,
} from '../db/schema.js';

type DiscoveryRow = typeof discoveries.$inferSelect;
export type WorkspaceRow = typeof workspaces.$inferSelect;
type ParticipantRow = typeof discoveryParticipants.$inferSelect;
type MessageRow = typeof discoveryMessages.$inferSelect;
type NoteRevisionRow = typeof discoveryNoteRevisions.$inferSelect;
type QuestionRow = typeof discoveryQuestions.$inferSelect;
type DecisionRow = typeof discoveryDecisions.$inferSelect;
type ExperimentProposalRow = typeof discoveryExperimentProposals.$inferSelect;
type ExperimentRunRow = typeof discoveryExperimentRuns.$inferSelect;
type ExperimentArtifactRow = typeof discoveryExperimentArtifacts.$inferSelect;

/** Everything needed to make the repository mirror deterministic; no caller identity is involved. */
export interface DiscoveryFileSnapshot {
  discovery: DiscoveryRow;
  workspace: WorkspaceRow;
  participants: { row: ParticipantRow; name: string }[];
  messages: { row: MessageRow; name: string }[];
  noteRevisions: { row: NoteRevisionRow; authorName: string | null }[];
  questions: { row: QuestionRow; authorName: string | null }[];
  decisions: { row: DecisionRow; authorName: string | null }[];
  experimentProposals: { row: ExperimentProposalRow; authorName: string | null }[];
  experimentRuns: {
    row: ExperimentRunRow;
    authorName: string | null;
    machineName: string | null;
    artifacts: ExperimentArtifactRow[];
  }[];
}

/** Loads the canonical database state mirrored into git, in deterministic order. */
export async function loadDiscoveryFileSnapshot(
  db: Db,
  discoveryId: string,
): Promise<DiscoveryFileSnapshot | null> {
  const [found] = await db
    .select({ discovery: discoveries, workspace: workspaces })
    .from(discoveries)
    .innerJoin(workspaces, eq(workspaces.id, discoveries.brainwavesWorkspaceId))
    .where(eq(discoveries.id, discoveryId));
  if (!found) return null;
  const [
    participants,
    messages,
    noteRevisions,
    questions,
    decisions,
    experimentProposals,
    experimentRunRows,
  ] = await Promise.all([
    db
      .select({ row: discoveryParticipants, name: users.name })
      .from(discoveryParticipants)
      .innerJoin(users, eq(users.id, discoveryParticipants.userId))
      .where(eq(discoveryParticipants.discoveryId, discoveryId))
      .orderBy(asc(discoveryParticipants.createdAt), asc(discoveryParticipants.userId)),
    db
      .select({ row: discoveryMessages, name: users.name })
      .from(discoveryMessages)
      .innerJoin(users, eq(users.id, discoveryMessages.userId))
      .where(eq(discoveryMessages.discoveryId, discoveryId))
      .orderBy(asc(discoveryMessages.createdAt), asc(discoveryMessages.id)),
    db
      .select({ row: discoveryNoteRevisions, authorName: users.name })
      .from(discoveryNoteRevisions)
      .leftJoin(users, eq(users.id, discoveryNoteRevisions.authorUserId))
      .where(eq(discoveryNoteRevisions.discoveryId, discoveryId))
      .orderBy(asc(discoveryNoteRevisions.revision)),
    db
      .select({ row: discoveryQuestions, authorName: users.name })
      .from(discoveryQuestions)
      .leftJoin(users, eq(users.id, discoveryQuestions.createdBy))
      .where(eq(discoveryQuestions.discoveryId, discoveryId))
      .orderBy(asc(discoveryQuestions.createdAt), asc(discoveryQuestions.id)),
    db
      .select({ row: discoveryDecisions, authorName: users.name })
      .from(discoveryDecisions)
      .leftJoin(users, eq(users.id, discoveryDecisions.createdBy))
      .where(eq(discoveryDecisions.discoveryId, discoveryId))
      .orderBy(asc(discoveryDecisions.createdAt), asc(discoveryDecisions.id)),
    db
      .select({ row: discoveryExperimentProposals, authorName: users.name })
      .from(discoveryExperimentProposals)
      .leftJoin(users, eq(users.id, discoveryExperimentProposals.createdBy))
      .where(eq(discoveryExperimentProposals.discoveryId, discoveryId))
      .orderBy(asc(discoveryExperimentProposals.createdAt), asc(discoveryExperimentProposals.id)),
    db
      .select({ row: discoveryExperimentRuns, authorName: users.name, machineName: machines.name })
      .from(discoveryExperimentRuns)
      .leftJoin(users, eq(users.id, discoveryExperimentRuns.createdBy))
      .leftJoin(machines, eq(machines.id, discoveryExperimentRuns.machineId))
      .where(eq(discoveryExperimentRuns.discoveryId, discoveryId))
      .orderBy(asc(discoveryExperimentRuns.createdAt), asc(discoveryExperimentRuns.id)),
  ]);
  const experimentArtifacts = experimentRunRows.length
    ? await db
        .select()
        .from(discoveryExperimentArtifacts)
        .where(
          inArray(
            discoveryExperimentArtifacts.runId,
            experimentRunRows.map(({ row }) => row.id),
          ),
        )
        .orderBy(asc(discoveryExperimentArtifacts.createdAt), asc(discoveryExperimentArtifacts.id))
    : [];
  return {
    discovery: found.discovery,
    workspace: found.workspace,
    participants,
    messages,
    noteRevisions,
    questions,
    decisions,
    experimentProposals,
    experimentRuns: experimentRunRows.map((run) => ({
      ...run,
      artifacts: experimentArtifacts.filter((artifact) => artifact.runId === run.row.id),
    })),
  };
}

const text = (body: string, empty = '_Empty._') => (body.trim() ? body.trimEnd() : empty);
const iso = (date: Date | null) => (date ? date.toISOString() : 'never');
const person = (name: string | null, id: string | null) =>
  `${name ?? 'Unknown'}${id ? ` (\`${id}\`)` : ''}`;

function directoryOf(row: DiscoveryRow): string {
  // Generated directories are top-level, conservative slugs. Refusing anything else prevents a
  // corrupted row or hostile manual edit from becoming a filesystem path primitive.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(row.directory))
    throw new Error(`Unsafe discovery directory ${JSON.stringify(row.directory)}`);
  return row.directory;
}

function markdownList(rows: string[]): string {
  return rows.length ? rows.map((row) => `- ${row}`).join('\n') : '- None yet.';
}

function renderReadme(snapshot: DiscoveryFileSnapshot): string {
  const { discovery } = snapshot;
  const contributors = new Map<string, string>();
  const contribute = (userId: string | null, name: string | null) => {
    if (userId) contributors.set(userId, name ?? 'Unknown');
  };
  for (const { row, name } of snapshot.messages) contribute(row.userId, name);
  for (const { row, authorName } of snapshot.noteRevisions)
    contribute(row.authorUserId, authorName);
  for (const { row, authorName } of snapshot.questions) contribute(row.createdBy, authorName);
  for (const { row, authorName } of snapshot.decisions) contribute(row.createdBy, authorName);
  for (const { row, authorName } of snapshot.experimentProposals)
    contribute(row.createdBy, authorName);
  return `# ${discovery.title}

${text(discovery.summary, '_No summary yet._')}

## Status

- State: \`${discovery.status}\`
- Discovery ID: \`${discovery.id}\`
- Opened: ${iso(discovery.createdAt)}
- Last metadata update: ${iso(discovery.updatedAt)}
- Abandoned: ${iso(discovery.abandonedAt)}
- Graduated: ${iso(discovery.graduatedAt)}
- Graduated workspace: ${discovery.graduatedWorkspaceId ? `\`${discovery.graduatedWorkspaceId}\`` : 'none'}
- Graduated project: ${discovery.graduatedProjectId ? `\`${discovery.graduatedProjectId}\`` : 'none'}

## Participants

${markdownList(
  snapshot.participants.map(
    ({ row, name }) => `${person(name, row.userId)} — ${row.role}, joined ${iso(row.createdAt)}`,
  ),
)}

## Contributors

${markdownList([...contributors].map(([userId, name]) => person(name, userId)))}

## Managed artifacts

This directory is mirrored from Kovan's discovery record. Kovan manages:

- \`notes/current.md\` and immutable \`notes/revisions/*.md\`
- \`conversation.md\`
- \`questions.md\`
- \`decisions.md\`
- \`experiments.md\`
- \`kovan-discovery.json\`

Other files in this directory are left alone for scratch experiment inputs, outputs, and provenance.
`;
}

function renderCurrentNote(snapshot: DiscoveryFileSnapshot): string {
  const latest = snapshot.noteRevisions.at(-1);
  return `# Current discovery note

- Revision: ${latest?.row.revision ?? 0}
- Author: ${latest ? person(latest.authorName, latest.row.authorUserId) : 'none'}
- Updated: ${latest ? iso(latest.row.createdAt) : 'never'}

---

${text(latest?.row.body ?? '', '_No note has been saved yet._')}
`;
}

function renderNoteRevision({
  row,
  authorName,
}: {
  row: NoteRevisionRow;
  authorName: string | null;
}): string {
  return `# Discovery note revision ${row.revision}

- Revision ID: \`${row.id}\`
- Author: ${person(authorName, row.authorUserId)}
- Created: ${iso(row.createdAt)}

---

${text(row.body)}
`;
}

function renderConversation(snapshot: DiscoveryFileSnapshot): string {
  const body = snapshot.messages.length
    ? snapshot.messages
        .map(
          ({ row, name }) => `## ${iso(row.createdAt)} — ${name}

- Message ID: \`${row.id}\`
- User ID: \`${row.userId}\`

${text(row.body)}
`,
        )
        .join('\n---\n\n')
    : '_No conversation yet._';
  return `# Conversation

${body}
`;
}

function renderQuestions(snapshot: DiscoveryFileSnapshot): string {
  const body = snapshot.questions.length
    ? snapshot.questions
        .map(
          ({ row, authorName }) => `## ${row.title}

- Question ID: \`${row.id}\`
- Status: \`${row.status}\`
- Created by: ${person(authorName, row.createdBy)}
- Created: ${iso(row.createdAt)}
- Updated: ${iso(row.updatedAt)}
- Resolved: ${iso(row.resolvedAt)}

### Context

${text(row.body, '_No additional context._')}

### Answer

${text(row.answer ?? '', '_No answer yet._')}
`,
        )
        .join('\n---\n\n')
    : '_No research questions yet._';
  return `# Research questions

${body}
`;
}

function renderDecisions(snapshot: DiscoveryFileSnapshot): string {
  const body = snapshot.decisions.length
    ? snapshot.decisions
        .map(
          ({ row, authorName }) => `## ${row.title}

- Decision ID: \`${row.id}\`
- Status: \`${row.status}\`
- Created by: ${person(authorName, row.createdBy)}
- Created: ${iso(row.createdAt)}
- Updated: ${iso(row.updatedAt)}
- Resolved: ${iso(row.resolvedAt)}
- Superseded: ${iso(row.supersededAt)}

### Rationale

${text(row.body, '_No rationale recorded._')}

### Outcome

${text(row.outcome ?? '', '_No outcome yet._')}

### Superseding reason

${text(row.supersededReason ?? '', '_Not superseded._')}
`,
        )
        .join('\n---\n\n')
    : '_No decisions yet._';
  return `# Decisions

${body}
`;
}

function renderExperiments(snapshot: DiscoveryFileSnapshot): string {
  const body = snapshot.experimentProposals.length
    ? snapshot.experimentProposals
        .map(
          ({ row, authorName }) => `## ${row.title}

- Experiment proposal ID: \`${row.id}\`
- Status: \`${row.status}\`
- Created by: ${person(authorName, row.createdBy)}
- Created: ${iso(row.createdAt)}
- Updated: ${iso(row.updatedAt)}
- Reviewed: ${iso(row.reviewedAt)}
- Resolved: ${iso(row.resolvedAt)}

### Hypothesis

${text(row.hypothesis, '_No hypothesis recorded._')}

### Method

${text(row.method, '_No method recorded._')}

### Review

${text(row.review ?? '', '_Not reviewed yet._')}

### Outcome

${text(row.outcome ?? '', '_No outcome yet._')}
`,
        )
        .join('\n---\n\n')
    : '_No experiment proposals yet._';
  const runs = snapshot.experimentRuns.length
    ? snapshot.experimentRuns
        .map(
          ({ row, authorName, machineName, artifacts }) => `## ${row.title}

- Run ID: \`${row.id}\`
- Status: \`${row.status}\`
- Proposal: ${row.proposalId ? `\`${row.proposalId}\`` : 'ad hoc'}
- Machine: ${machineName ?? 'unknown'} (\`${row.machineId}\`)
- Created by: ${person(authorName, row.createdBy)}
- Created: ${iso(row.createdAt)}
- Started: ${iso(row.startedAt)}
- Ended: ${iso(row.endedAt)}
- Exit code: ${row.exitCode ?? 'none'}
- End reason: ${row.endReason ?? 'none'}
- Error: ${row.error ?? 'none'}
- Files: \`experiments/runs/${row.id}/\`

### Artifacts

${markdownList(
  artifacts.map(
    (artifact) =>
      `${artifact.kind} \`${artifact.path}\` — ${artifact.sizeBytes} bytes, sha256 \`${artifact.sha256}\`${artifact.omitted ? ', bytes omitted by capture budget' : ''}`,
  ),
)}
`,
        )
        .join('\n---\n\n')
    : '_No experiment runs yet._';
  return `# Experiment proposals

${body}

# Experiment runs

${runs}
`;
}

function renderManifest(snapshot: DiscoveryFileSnapshot): string {
  const { discovery, workspace } = snapshot;
  return `${JSON.stringify(
    {
      format: 1,
      discovery: {
        id: discovery.id,
        orgId: discovery.orgId,
        brainwavesWorkspaceId: discovery.brainwavesWorkspaceId,
        directory: discovery.directory,
        title: discovery.title,
        summary: discovery.summary,
        status: discovery.status,
        createdBy: discovery.createdBy,
        createdAt: iso(discovery.createdAt),
        updatedAt: iso(discovery.updatedAt),
        abandonedAt: discovery.abandonedAt?.toISOString() ?? null,
        graduatedAt: discovery.graduatedAt?.toISOString() ?? null,
        graduatedWorkspaceId: discovery.graduatedWorkspaceId,
        graduatedProjectId: discovery.graduatedProjectId,
      },
      repository: {
        workspaceId: workspace.id,
        repoUrl: workspace.repoUrl,
        defaultBranch: workspace.defaultBranch,
      },
      artifacts: {
        participants: snapshot.participants.map(({ row }) => row.userId),
        messages: snapshot.messages.map(({ row }) => ({
          id: row.id,
          userId: row.userId,
          createdAt: iso(row.createdAt),
        })),
        noteRevisions: snapshot.noteRevisions.map(({ row }) => ({
          id: row.id,
          revision: row.revision,
          authorUserId: row.authorUserId,
          createdAt: iso(row.createdAt),
        })),
        questions: snapshot.questions.map(({ row }) => ({
          id: row.id,
          status: row.status,
          updatedAt: iso(row.updatedAt),
          resolvedAt: row.resolvedAt?.toISOString() ?? null,
        })),
        decisions: snapshot.decisions.map(({ row }) => ({
          id: row.id,
          status: row.status,
          updatedAt: iso(row.updatedAt),
          resolvedAt: row.resolvedAt?.toISOString() ?? null,
          supersededAt: row.supersededAt?.toISOString() ?? null,
        })),
        experimentProposals: snapshot.experimentProposals.map(({ row }) => ({
          id: row.id,
          status: row.status,
          updatedAt: iso(row.updatedAt),
          reviewedAt: row.reviewedAt?.toISOString() ?? null,
          resolvedAt: row.resolvedAt?.toISOString() ?? null,
        })),
        experimentRuns: snapshot.experimentRuns.map(({ row, artifacts }) => ({
          id: row.id,
          proposalId: row.proposalId,
          machineId: row.machineId,
          status: row.status,
          exitCode: row.exitCode,
          endReason: row.endReason,
          updatedAt: iso(row.updatedAt),
          endedAt: row.endedAt?.toISOString() ?? null,
          artifacts: artifacts.map((artifact) => ({
            kind: artifact.kind,
            path: artifact.path,
            sizeBytes: artifact.sizeBytes,
            sha256: artifact.sha256,
            omitted: artifact.omitted,
          })),
        })),
      },
    },
    null,
    2,
  )}\n`;
}

/** Repository-relative managed files for one discovery. Unknown files in its directory are not managed. */
export function renderDiscoveryFiles(
  snapshot: DiscoveryFileSnapshot,
): Record<string, string | Buffer> {
  const dir = directoryOf(snapshot.discovery);
  const files: Record<string, string | Buffer> = {
    [`${dir}/README.md`]: renderReadme(snapshot),
    [`${dir}/notes/current.md`]: renderCurrentNote(snapshot),
    [`${dir}/conversation.md`]: renderConversation(snapshot),
    [`${dir}/questions.md`]: renderQuestions(snapshot),
    [`${dir}/decisions.md`]: renderDecisions(snapshot),
    [`${dir}/experiments.md`]: renderExperiments(snapshot),
    [`${dir}/kovan-discovery.json`]: renderManifest(snapshot),
  };
  for (const revision of snapshot.noteRevisions) {
    files[`${dir}/notes/revisions/${String(revision.row.revision).padStart(6, '0')}.md`] =
      renderNoteRevision(revision);
  }
  for (const run of snapshot.experimentRuns) {
    const base = `${dir}/experiments/runs/${run.row.id}`;
    files[`${base}/run.json`] = `${JSON.stringify(
      {
        id: run.row.id,
        discoveryId: run.row.discoveryId,
        proposalId: run.row.proposalId,
        title: run.row.title,
        status: run.row.status,
        machine: { id: run.row.machineId, name: run.machineName },
        createdBy: { id: run.row.createdBy, name: run.authorName },
        command: run.row.command,
        attempt: run.row.attempt,
        exitCode: run.row.exitCode,
        endReason: run.row.endReason,
        error: run.row.error,
        createdAt: run.row.createdAt.toISOString(),
        claimedAt: run.row.claimedAt?.toISOString() ?? null,
        startedAt: run.row.startedAt?.toISOString() ?? null,
        endedAt: run.row.endedAt?.toISOString() ?? null,
        artifacts: run.artifacts.map((artifact) => ({
          kind: artifact.kind,
          path: artifact.path,
          sizeBytes: artifact.sizeBytes,
          sha256: artifact.sha256,
          omitted: artifact.omitted,
        })),
      },
      null,
      2,
    )}\n`;
    files[`${base}/command.sh`] = run.row.command;
    if (run.row.log !== null) files[`${base}/log.txt`] = run.row.log;
    for (const artifact of run.artifacts) {
      if (
        artifact.path.length === 0 ||
        artifact.path.startsWith('/') ||
        artifact.path.includes('\\') ||
        artifact.path.split('/').some((part) => !part || part === '.' || part === '..')
      )
        throw new Error(`Unsafe experiment artifact path ${JSON.stringify(artifact.path)}`);
      if (artifact.contentBase64 === null) continue;
      files[`${base}/${artifact.kind === 'input' ? 'inputs' : 'outputs'}/${artifact.path}`] =
        Buffer.from(artifact.contentBase64, 'base64');
    }
  }
  return files;
}

/** Stable fingerprint of the exact desired managed-file snapshot. */
export function fingerprintDiscoveryFiles(files: Record<string, string | Buffer>): string {
  const hash = createHash('sha256');
  for (const path of Object.keys(files).sort()) {
    hash.update(path);
    hash.update('\0');
    const content = files[path]!;
    hash.update(createHash('sha256').update(content).digest('hex'));
    hash.update('\n');
  }
  return hash.digest('hex');
}
