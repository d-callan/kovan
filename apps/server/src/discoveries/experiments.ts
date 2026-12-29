import {
  isSafeExperimentPath,
  redactText,
  type CreateDiscoveryExperimentRun,
  type DiscoveryExperimentArtifact,
  type DiscoveryExperimentAssignment,
  type DiscoveryExperimentRun,
} from '@kovan/shared';
import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  discoveryExperimentArtifacts,
  discoveryExperimentProposals,
  discoveryExperimentRuns,
  machines,
} from '../db/schema.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { machineRunLeaseActive, type Machines } from '../machines.js';
import { actingPrincipal } from '../scope.js';
import type { Discoveries } from './service.js';

type RunRow = typeof discoveryExperimentRuns.$inferSelect;
type ArtifactRow = typeof discoveryExperimentArtifacts.$inferSelect;
type CompleteArtifact = {
  path: string;
  sizeBytes: number;
  sha256: string;
  contentBase64: string | null;
  omitted: boolean;
};

const OPEN = ['queued', 'claimed', 'running'] as const;
const LIVE = ['claimed', 'running'] as const;
const MAX_INPUT_BYTES = 500_000;
const MAX_OUTPUT_CAPTURE_BYTES = 2_000_000;
const iso = (date: Date | null) => date?.toISOString() ?? null;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function shape(row: RunRow): DiscoveryExperimentRun {
  return {
    id: row.id,
    discoveryId: row.discoveryId,
    proposalId: row.proposalId,
    machineId: row.machineId,
    title: row.title,
    command: row.command,
    status: row.status,
    attempt: row.attempt,
    exitCode: row.exitCode,
    endReason: row.endReason,
    error: row.error,
    active: machineRunLeaseActive(row),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    claimedAt: iso(row.claimedAt),
    startedAt: iso(row.startedAt),
    runHeartbeatAt: iso(row.runHeartbeatAt),
    cancellationRequestedAt: iso(row.cancellationRequestedAt),
    endedAt: iso(row.endedAt),
  };
}

function artifactShape(row: ArtifactRow): DiscoveryExperimentArtifact {
  return {
    id: row.id,
    runId: row.runId,
    kind: row.kind,
    path: row.path,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    contentBase64: row.contentBase64,
    omitted: row.omitted,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Scratch experiment executions. Unlike task machine runs these are shell commands in a fresh
 * per-run scratch directory: they do not require a repository checkout, harness account, or
 * implementation task. The canonical inputs, status, log, and capped output artifacts are in
 * the database; discovery file sync mirrors them into brainwaves for provenance.
 */
export class DiscoveryExperiments {
  constructor(
    private readonly db: Db,
    private readonly discoveries: Discoveries,
    private readonly machinesService: Machines,
  ) {}

  async list(discoveryId: string, userId: string): Promise<DiscoveryExperimentRun[]> {
    await this.discoveries.require(discoveryId, userId);
    const rows = await this.db
      .select()
      .from(discoveryExperimentRuns)
      .where(eq(discoveryExperimentRuns.discoveryId, discoveryId))
      .orderBy(desc(discoveryExperimentRuns.createdAt))
      .limit(100);
    return rows.map(shape);
  }

  async detail(
    runId: string,
    userId: string,
  ): Promise<{
    run: DiscoveryExperimentRun;
    artifacts: DiscoveryExperimentArtifact[];
    log: string;
  }> {
    const [row] = await this.db
      .select()
      .from(discoveryExperimentRuns)
      .where(eq(discoveryExperimentRuns.id, runId));
    if (!row) throw notFound('Experiment run not found');
    await this.discoveries.require(row.discoveryId, userId);
    const artifacts = await this.db
      .select()
      .from(discoveryExperimentArtifacts)
      .where(eq(discoveryExperimentArtifacts.runId, row.id));
    return { run: shape(row), artifacts: artifacts.map(artifactShape), log: row.log ?? '' };
  }

  /** Creates an explicit experiment assignment on one of the caller's own machines. */
  async create(
    discoveryId: string,
    userId: string,
    input: CreateDiscoveryExperimentRun,
  ): Promise<DiscoveryExperimentRun> {
    const access = await this.discoveries.require(discoveryId, userId);
    if (access.discovery.status !== 'active')
      throw conflict('Only an active discovery can run scratch experiments.');
    const principal = await actingPrincipal(this.db, userId);
    if (!principal) throw forbidden();
    const totalInput = input.inputFiles.reduce((n, file) => n + Buffer.byteLength(file.content), 0);
    if (totalInput > MAX_INPUT_BYTES)
      throw badRequest('Experiment input files may not exceed 500 KB in total.');
    const paths = new Set<string>();
    for (const file of input.inputFiles) {
      if (!isSafeExperimentPath(file.path)) throw badRequest(`Unsafe experiment path ${file.path}`);
      if (paths.has(file.path)) throw badRequest(`Duplicate experiment input path ${file.path}`);
      paths.add(file.path);
    }
    if (input.proposalId) {
      const [proposal] = await this.db
        .select()
        .from(discoveryExperimentProposals)
        .where(eq(discoveryExperimentProposals.id, input.proposalId));
      if (!proposal || proposal.discoveryId !== discoveryId)
        throw notFound('Experiment proposal not found');
      if (proposal.status !== 'accepted')
        throw conflict(
          'Accept the experiment proposal before running it as a proposal experiment.',
        );
    }
    const machineId = await this.machinesService.chooseOrg(
      access.discovery.orgId,
      userId,
      input.machine,
    );
    const row = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(discoveryExperimentRuns)
        .values({
          discoveryId,
          proposalId: input.proposalId,
          machineId,
          title: input.title || input.command.split(/\r?\n/, 1)[0]!.slice(0, 160),
          command: input.command,
          createdBy: principal.id,
        })
        .returning();
      for (const file of input.inputFiles) {
        const bytes = Buffer.from(file.content, 'utf8');
        await tx.insert(discoveryExperimentArtifacts).values({
          runId: inserted!.id,
          kind: 'input',
          path: file.path,
          sizeBytes: bytes.length,
          sha256: sha256(bytes),
          contentBase64: bytes.toString('base64'),
          omitted: false,
        });
      }
      return inserted!;
    });
    return shape(row);
  }

  /** Open assignments for a machine, including the canonical input files needed to execute them. */
  async assignments(
    machineId: string,
    instanceId: string | null,
  ): Promise<DiscoveryExperimentAssignment[]> {
    const rows = await this.db
      .select()
      .from(discoveryExperimentRuns)
      .where(
        and(
          eq(discoveryExperimentRuns.machineId, machineId),
          inArray(discoveryExperimentRuns.status, OPEN),
        ),
      )
      .orderBy(discoveryExperimentRuns.createdAt);
    const visible = rows.filter(
      (run) =>
        run.status === 'queued' ||
        (instanceId ? run.claimedInstanceId === instanceId : run.claimedInstanceId === null),
    );
    if (!visible.length) return [];
    const artifacts = await this.db
      .select()
      .from(discoveryExperimentArtifacts)
      .where(
        and(
          inArray(
            discoveryExperimentArtifacts.runId,
            visible.map((run) => run.id),
          ),
          eq(discoveryExperimentArtifacts.kind, 'input'),
        ),
      );
    return visible.map((run) => ({
      run: shape(run),
      inputFiles: artifacts
        .filter((artifact) => artifact.runId === run.id)
        .map((artifact) => ({ path: artifact.path, contentBase64: artifact.contentBase64 ?? '' })),
    }));
  }

  private async ownedRun(runId: string, userId: string, instanceId: string | null) {
    const [row] = await this.db
      .select()
      .from(discoveryExperimentRuns)
      .where(eq(discoveryExperimentRuns.id, runId));
    if (!row) throw notFound('Experiment run not found');
    const machine = await this.machinesService.connectorMachine(row.machineId, userId);
    this.machinesService.requireActiveInstance(machine, instanceId);
    if (row.claimedInstanceId && row.claimedInstanceId !== instanceId)
      throw conflict('This experiment run belongs to another connector instance.');
    return row;
  }

  async claim(
    runId: string,
    userId: string,
    instanceId: string | null,
  ): Promise<DiscoveryExperimentRun> {
    const row = await this.ownedRun(runId, userId, instanceId);
    if (
      row.status === 'claimed' &&
      row.claimedBy === userId &&
      row.claimedInstanceId === instanceId
    )
      return shape(row);
    if (row.status !== 'queued') throw conflict('This experiment run has already been claimed.');
    const now = new Date();
    const [updated] = await this.db
      .update(discoveryExperimentRuns)
      .set({
        status: 'claimed',
        claimedBy: userId,
        claimedInstanceId: instanceId,
        claimedAt: now,
        updatedAt: now,
      })
      .where(
        and(eq(discoveryExperimentRuns.id, row.id), eq(discoveryExperimentRuns.status, 'queued')),
      )
      .returning();
    if (!updated) throw conflict('This experiment run has already been claimed.');
    return shape(updated);
  }

  async start(
    runId: string,
    userId: string,
    instanceId: string | null,
  ): Promise<DiscoveryExperimentRun> {
    const row = await this.ownedRun(runId, userId, instanceId);
    if (
      row.status === 'running' &&
      row.claimedBy === userId &&
      row.claimedInstanceId === instanceId
    )
      return shape(row);
    if (row.status !== 'claimed') throw conflict('Claim the experiment run before starting it.');
    const now = new Date();
    const [updated] = await this.db
      .update(discoveryExperimentRuns)
      .set({ status: 'running', startedAt: now, runHeartbeatAt: now, updatedAt: now })
      .where(
        and(eq(discoveryExperimentRuns.id, row.id), eq(discoveryExperimentRuns.status, 'claimed')),
      )
      .returning();
    if (!updated) throw conflict('This experiment run is no longer waiting to start.');
    return shape(updated);
  }

  /** Machine proof-of-life for running experiments, carried by the ordinary connector heartbeat. */
  async touch(machineId: string, instanceId: string | null, runIds: string[]): Promise<void> {
    if (!runIds.length) return;
    await this.db
      .update(discoveryExperimentRuns)
      .set({ runHeartbeatAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(discoveryExperimentRuns.machineId, machineId),
          inArray(discoveryExperimentRuns.id, runIds),
          eq(discoveryExperimentRuns.status, 'running'),
          instanceId
            ? eq(discoveryExperimentRuns.claimedInstanceId, instanceId)
            : isNull(discoveryExperimentRuns.claimedInstanceId),
        ),
      );
  }

  /**
   * Completes a run and stores its capped output artifacts atomically with the status transition.
   * Duplicate completion is harmless but does not append duplicate artifacts.
   */
  async complete(
    runId: string,
    userId: string,
    instanceId: string | null,
    input: {
      exitCode: number | null;
      error?: string;
      log: string;
      artifacts: CompleteArtifact[];
    },
  ): Promise<{ run: DiscoveryExperimentRun; changed: boolean }> {
    const row = await this.ownedRun(runId, userId, instanceId);
    if (!OPEN.includes(row.status as (typeof OPEN)[number]))
      return { run: shape(row), changed: false };
    if (row.status === 'queued') throw conflict('Claim the experiment run before completing it.');
    const totalCaptured = input.artifacts.reduce(
      (n, artifact) =>
        n + (artifact.contentBase64 ? Buffer.from(artifact.contentBase64, 'base64').length : 0),
      0,
    );
    if (totalCaptured > MAX_OUTPUT_CAPTURE_BYTES)
      throw badRequest('Experiment output capture may not exceed 2 MB in total.');
    if (new Set(input.artifacts.map((artifact) => artifact.path)).size !== input.artifacts.length)
      throw badRequest('Duplicate experiment output artifact path.');
    for (const artifact of input.artifacts) {
      if (!isSafeExperimentPath(artifact.path))
        throw badRequest(`Unsafe artifact path ${artifact.path}`);
      const bytes = artifact.contentBase64 ? Buffer.from(artifact.contentBase64, 'base64') : null;
      if (bytes && (bytes.length !== artifact.sizeBytes || sha256(bytes) !== artifact.sha256))
        throw badRequest(`Artifact ${artifact.path} does not match its size or digest.`);
    }
    const cancelled = Boolean(row.cancellationRequestedAt) || input.error === 'cancelled';
    const failed = !cancelled && (input.error !== undefined || input.exitCode !== 0);
    const status = cancelled ? 'cancelled' : failed ? 'failed' : 'succeeded';
    const now = new Date();
    const updated = await this.db.transaction(async (tx) => {
      const [closed] = await tx
        .update(discoveryExperimentRuns)
        .set({
          status,
          exitCode: input.exitCode,
          endReason: cancelled ? 'cancelled' : failed ? 'failed' : 'completed',
          error: cancelled
            ? null
            : failed
              ? (
                  input.error ?? `The command exited with code ${input.exitCode ?? 'unknown'}.`
                ).slice(0, 1000)
              : null,
          log: redactText(input.log).slice(0, 200_000),
          endedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(discoveryExperimentRuns.id, row.id),
            inArray(discoveryExperimentRuns.status, LIVE),
          ),
        )
        .returning();
      if (!closed) return null;
      for (const artifact of input.artifacts) {
        await tx.insert(discoveryExperimentArtifacts).values({
          runId: row.id,
          kind: 'output',
          path: artifact.path,
          sizeBytes: artifact.sizeBytes,
          sha256: artifact.sha256,
          contentBase64: artifact.contentBase64,
          omitted: artifact.omitted,
        });
      }
      return closed;
    });
    if (!updated) return { run: shape(row), changed: false };
    return { run: shape(updated), changed: true };
  }

  /** The creator or machine owner cancels. Live processes are stopped by their connector. */
  async cancel(runId: string, userId: string): Promise<DiscoveryExperimentRun> {
    const [row] = await this.db
      .select()
      .from(discoveryExperimentRuns)
      .where(eq(discoveryExperimentRuns.id, runId));
    if (!row) throw notFound('Experiment run not found');
    await this.discoveries.require(row.discoveryId, userId);
    const principal = await actingPrincipal(this.db, userId);
    const [machine] = await this.db.select().from(machines).where(eq(machines.id, row.machineId));
    if (!principal || (row.createdBy !== principal.id && machine?.ownerId !== principal.id))
      throw forbidden('Only the experiment creator or machine owner can cancel it.');
    if (!OPEN.includes(row.status as (typeof OPEN)[number]))
      throw conflict('This experiment run has already ended.');
    const now = new Date();
    if (row.status === 'queued' || !machineRunLeaseActive(row)) {
      const [closed] = await this.db
        .update(discoveryExperimentRuns)
        .set({ status: 'cancelled', endReason: 'cancelled', endedAt: now, updatedAt: now })
        .where(eq(discoveryExperimentRuns.id, row.id))
        .returning();
      return shape(closed!);
    }
    if (!row.cancellationRequestedAt)
      await this.db
        .update(discoveryExperimentRuns)
        .set({ cancellationRequestedAt: now, updatedAt: now })
        .where(eq(discoveryExperimentRuns.id, row.id));
    const [current] = await this.db
      .select()
      .from(discoveryExperimentRuns)
      .where(eq(discoveryExperimentRuns.id, row.id));
    return shape(current!);
  }

  /** Closes claimed/running experiments whose connector proof-of-life expired. */
  async expireStaleRuns(): Promise<RunRow[]> {
    const rows = await this.db
      .select()
      .from(discoveryExperimentRuns)
      .where(inArray(discoveryExperimentRuns.status, LIVE));
    const expired: RunRow[] = [];
    for (const row of rows) {
      if (machineRunLeaseActive(row)) continue;
      const now = new Date();
      const cancelled = Boolean(row.cancellationRequestedAt);
      const [updated] = await this.db
        .update(discoveryExperimentRuns)
        .set({
          status: cancelled ? 'cancelled' : 'failed',
          endReason: cancelled ? 'cancelled' : 'lease_expired',
          error: cancelled
            ? null
            : row.status === 'claimed'
              ? 'The machine claimed this experiment but stopped reporting before it started.'
              : 'The machine stopped reporting while this experiment was running.',
          endedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(discoveryExperimentRuns.id, row.id),
            inArray(discoveryExperimentRuns.status, LIVE),
          ),
        )
        .returning();
      if (updated) expired.push(updated);
    }
    return expired;
  }
}
