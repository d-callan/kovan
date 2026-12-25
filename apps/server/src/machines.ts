import {
  can,
  canAdministerOrg,
  normalizeRepoUrl,
  type Machine,
  type MachineHeartbeatSchema,
  type RegisterMachineSchema,
} from '@kovan/shared';
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db } from './db/client.js';
import { apiKeys, machines, orgMembers, sessions, users, workspaces } from './db/schema.js';
import { conflict, forbidden, notFound } from './errors.js';
import { getRole } from './authz.js';
import { inScope, isOrg, orgOfWorkspace, orgWorkspaceIds, type Scope } from './scope.js';

/** A machine reports every 30 seconds; three missed reports and it counts as offline. */
export const ONLINE_MS = 90_000;

type MachineRow = typeof machines.$inferSelect;
type Register = z.infer<typeof RegisterMachineSchema>;
type Heartbeat = z.infer<typeof MachineHeartbeatSchema>;

const repoKey = (remote: string) => normalizeRepoUrl(remote) ?? remote.trim();

/**
 * Machines that run agents through an outbound connector. Each is owned by the person who
 * created its connector credential, reports what it has (agents, checkouts, slots) and when
 * it was last heard from. Personal machines are remote-code-execution capability for their
 * owner only; work can be sent to one of the caller's own machines, or the least busy one
 * holding the repository.
 */
export class Machines {
  constructor(private readonly db: Db) {}

  /** Registers a personal machine, or updates it when the same connector credential reports again. */
  async register(scope: Scope, userId: string, input: Register): Promise<Machine> {
    const ownerId = await this.registrationOwner(userId);
    if (!ownerId)
      throw forbidden('Register machines as a person or with a machine API key a person created.');
    const values = {
      platform: input.platform,
      connectorVersion: input.connectorVersion,
      slots: input.slots,
      agents: input.agents,
      repos: input.repos.map((r) => ({ remote: repoKey(r.remote), path: r.path })),
      lastSeenAt: new Date(),
    };
    // Machine names are owner-scoped: two people may both have a personal "laptop" here.
    const [existing] = await this.db
      .select()
      .from(machines)
      .where(
        and(inScope(machines, scope), eq(machines.name, input.name), eq(machines.ownerId, ownerId)),
      );
    if (existing && existing.userId !== userId)
      throw conflict(`Another connector credential already registered "${input.name}".`);
    const [row] = existing
      ? await this.db.update(machines).set(values).where(eq(machines.id, existing.id)).returning()
      : await this.db
          .insert(machines)
          .values({
            ...(isOrg(scope) ? { orgId: scope.orgId } : { workspaceId: scope.workspaceId }),
            userId,
            ownerId,
            access: 'personal',
            name: input.name,
            ...values,
          })
          .returning();
    return (await this.toMachines([row!]))[0]!;
  }

  /** The machine's report: it is alive, and what it has now. */
  async heartbeat(machineId: string, userId: string, input: Heartbeat): Promise<Machine> {
    const row = await this.own(machineId, userId);
    const seenAt = new Date();
    const [updated] = await this.db
      .update(machines)
      .set({
        lastSeenAt: seenAt,
        ...(input.connectorVersion !== undefined
          ? { connectorVersion: input.connectorVersion }
          : {}),
        ...(input.slots !== undefined ? { slots: input.slots } : {}),
        ...(input.agents !== undefined ? { agents: input.agents } : {}),
        ...(input.repos !== undefined
          ? { repos: input.repos.map((r) => ({ remote: repoKey(r.remote), path: r.path })) }
          : {}),
      })
      .where(eq(machines.id, row.id))
      .returning();
    if (input.activeSessions?.length)
      await this.db
        .update(sessions)
        .set({ machineRunHeartbeatAt: seenAt })
        .where(
          and(
            eq(sessions.machineId, row.id),
            eq(sessions.status, 'active'),
            inArray(sessions.id, input.activeSessions),
          ),
        );
    return (await this.toMachines([updated!]))[0]!;
  }

  /** The machines this principal may use in a workspace: personal machines they own. */
  async list(workspaceId: string, userId: string): Promise<Machine[]> {
    const orgId = await orgOfWorkspace(this.db, workspaceId);
    const rows = await this.db
      .select()
      .from(machines)
      .where(
        orgId
          ? or(eq(machines.workspaceId, workspaceId), eq(machines.orgId, orgId))
          : eq(machines.workspaceId, workspaceId),
      )
      .orderBy(machines.name);
    return this.visibleTo(rows, userId);
  }

  /** The organization machines this principal may use. */
  async listOrg(orgId: string, userId: string): Promise<Machine[]> {
    const ids = await orgWorkspaceIds(this.db, orgId);
    const rows = await this.db
      .select()
      .from(machines)
      .where(
        ids.length
          ? or(eq(machines.orgId, orgId), inArray(machines.workspaceId, ids))
          : eq(machines.orgId, orgId),
      )
      .orderBy(machines.name);
    return this.visibleTo(rows, userId);
  }

  async remove(scope: Scope, machineId: string, userId: string): Promise<MachineRow> {
    const [row] = await this.db
      .select()
      .from(machines)
      .where(and(eq(machines.id, machineId), inScope(machines, scope)));
    if (!row) throw notFound('Machine not found');
    const principal = await this.principalOf(userId);
    if (row.ownerId !== principal && !(await this.managesScope(scope, userId)))
      throw forbidden('Only the machine owner or an administrator can remove it.');
    const [gone] = await this.db.delete(machines).where(eq(machines.id, row.id)).returning();
    return gone!;
  }

  /**
   * Where new work in this workspace runs. A machine by id must be in the workspace, online
   * and have a free slot; "auto" takes the least busy online machine that holds the
   * workspace's repository (any machine when the workspace has no remote).
   */
  async choose(workspaceId: string, userId: string, choice: string): Promise<string> {
    const list = await this.list(workspaceId, userId);
    if (choice !== 'auto') {
      const m = list.find((x) => x.id === choice);
      if (!m) throw notFound('Machine not found');
      if (!m.online) throw conflict(`${m.name} is offline.`);
      if (m.running >= m.slots)
        throw conflict(`${m.name} is busy (${m.running} of ${m.slots} slots in use).`);
      return m.id;
    }
    const [ws] = await this.db
      .select({ repoUrl: workspaces.repoUrl })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    const repo = ws?.repoUrl ?? null;
    const holding = list.filter((m) => !repo || m.repos.some((r) => r.remote === repo));
    const free = holding.filter((m) => m.online && m.running < m.slots);
    if (free.length === 0)
      throw conflict(
        holding.length === 0
          ? `No registered machine holds ${repo ?? 'this repository'}.`
          : holding.some((m) => m.online)
            ? 'Every machine that holds the repository is busy.'
            : 'No machine that holds the repository is online.',
      );
    free.sort(
      (a, b) =>
        a.running / a.slots - b.running / b.slots ||
        Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt),
    );
    return free[0]!.id;
  }

  /** Active sessions assigned to a machine: the work its connector should be running. */
  async work(
    machineId: string,
  ): Promise<{ sessionId: string; instructions?: string; harness?: string; model?: string }[]> {
    const rows = await this.db
      .select({
        sessionId: sessions.id,
        instructions: sessions.instructions,
        harness: sessions.machineHarness,
        model: sessions.machineModel,
        startedAt: sessions.machineStartedAt,
        completedAt: sessions.machineCompletedAt,
        error: sessions.machineError,
      })
      .from(sessions)
      .where(and(eq(sessions.machineId, machineId), eq(sessions.status, 'active')));
    return rows.map((row) => ({
      sessionId: row.sessionId,
      ...(row.instructions && !row.startedAt && !row.completedAt && !row.error
        ? {
            instructions: row.instructions,
            ...(row.harness ? { harness: row.harness } : {}),
            ...(row.model ? { model: row.model } : {}),
          }
        : {}),
    }));
  }

  /** The owning connector reports whether assigned instructions started on the machine. */
  async reportRun(
    sessionId: string,
    machineId: string,
    userId: string,
    outcome: 'started' | 'failed',
    error?: string,
  ): Promise<void> {
    const [row] = await this.db
      .select({ machineId: sessions.machineId })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    if (!row || row.machineId !== machineId) throw notFound('Machine assignment not found');
    await this.own(machineId, userId);
    const reportedAt = new Date();
    await this.db
      .update(sessions)
      .set(
        outcome === 'started'
          ? {
              machineStartedAt: reportedAt,
              machineRunHeartbeatAt: reportedAt,
              machineError: null,
              updatedAt: reportedAt,
            }
          : {
              machineError: (error ?? 'The machine could not start the work.').slice(0, 1000),
              updatedAt: reportedAt,
            },
      )
      .where(eq(sessions.id, sessionId));
  }

  /** Explicitly retries pending machine instructions after a failure or offline stall. */
  async retry(sessionId: string, userId: string): Promise<void> {
    const [row] = await this.db
      .select({
        machineId: sessions.machineId,
        instructions: sessions.instructions,
        startedAt: sessions.machineStartedAt,
        runHeartbeatAt: sessions.machineRunHeartbeatAt,
        completedAt: sessions.machineCompletedAt,
        error: sessions.machineError,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    if (!row?.machineId || !row.instructions) throw notFound('Machine assignment not found');
    const [machine] = await this.db.select().from(machines).where(eq(machines.id, row.machineId));
    if (!machine) throw notFound('Machine not found');
    if ((await this.principalOf(userId)) !== machine.ownerId)
      throw forbidden('Only the machine owner can retry its assigned work.');
    const now = Date.now();
    const online = now - machine.lastSeenAt.getTime() < ONLINE_MS;
    const runSeenAt = row.runHeartbeatAt ?? row.startedAt;
    const runActive = Boolean(
      row.startedAt &&
      !row.error &&
      !row.completedAt &&
      runSeenAt &&
      now - runSeenAt.getTime() < ONLINE_MS,
    );
    if (runActive && online)
      throw conflict('The machine run is still active; wait for it or end the session first.');
    await this.db
      .update(sessions)
      .set({
        machineStartedAt: null,
        machineRunHeartbeatAt: null,
        machineCompletedAt: null,
        machineError: null,
        updatedAt: new Date(),
      })
      .where(eq(sessions.id, sessionId));
  }

  /** Current lease state for every unfinished machine run, for stall transition announcements. */
  async leaseStates(): Promise<{ sessionId: string; active: boolean }[]> {
    const rows = await this.db
      .select({
        sessionId: sessions.id,
        startedAt: sessions.machineStartedAt,
        runHeartbeatAt: sessions.machineRunHeartbeatAt,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.status, 'active'),
          isNotNull(sessions.machineId),
          isNotNull(sessions.instructions),
          isNotNull(sessions.machineStartedAt),
          isNull(sessions.machineCompletedAt),
          isNull(sessions.machineError),
        ),
      );
    const now = Date.now();
    return rows.map((row) => {
      const seenAt = row.runHeartbeatAt ?? row.startedAt!;
      return { sessionId: row.sessionId, active: now - seenAt.getTime() < ONLINE_MS };
    });
  }

  /** Active sessions assigned to machines that stopped reporting. */
  async lost(): Promise<{ sessionId: string; machine: string }[]> {
    return this.db
      .select({ sessionId: sessions.id, machine: machines.name })
      .from(sessions)
      .innerJoin(machines, eq(machines.id, sessions.machineId))
      .where(
        and(
          eq(sessions.status, 'active'),
          lt(machines.lastSeenAt, new Date(Date.now() - ONLINE_MS)),
        ),
      );
  }

  /** The member a machine reports as (its API key's), or null when it was removed. */
  async nameOf(machineId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ name: machines.name })
      .from(machines)
      .where(eq(machines.id, machineId));
    return row?.name ?? null;
  }

  async userOf(machineId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ userId: machines.userId })
      .from(machines)
      .where(eq(machines.id, machineId));
    return row?.userId ?? null;
  }

  /** The machine running a session says where its checkout is. */
  async setCheckout(sessionId: string, userId: string, path: string): Promise<void> {
    const [row] = await this.db
      .select({ machineId: sessions.machineId })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    if (!row) throw notFound('Session not found');
    if (!row.machineId) throw conflict('This session is not running on a registered machine.');
    await this.own(row.machineId, userId);
    await this.db
      .update(sessions)
      .set({ worktreePath: path, updatedAt: new Date() })
      .where(eq(sessions.id, sessionId));
  }

  /** The person a user session or credential acts for when choosing execution resources. */
  private async principalOf(userId: string): Promise<string> {
    return (await this.registrationOwner(userId)) ?? userId;
  }

  private async managesScope(scope: Scope, userId: string): Promise<boolean> {
    if (isOrg(scope)) {
      const [member] = await this.db
        .select({ role: orgMembers.role })
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, scope.orgId), eq(orgMembers.userId, userId)));
      return canAdministerOrg(member?.role);
    }
    const role = await getRole(this.db, scope.workspaceId, userId);
    return role !== null && can(role, 'workspace.manageSettings');
  }

  /** Direct connectors own their machines as the signed-in person; machine keys act for their creator. */
  private async registrationOwner(userId: string): Promise<string | null> {
    const [user] = await this.db
      .select({ kind: users.kind })
      .from(users)
      .where(eq(users.id, userId));
    if (user?.kind === 'human') return userId;
    if (user?.kind !== 'service') return null;
    const [key] = await this.db
      .select({ createdBy: apiKeys.createdBy })
      .from(apiKeys)
      .where(eq(apiKeys.userId, userId));
    return key?.createdBy ?? null;
  }

  private async visibleTo(rows: MachineRow[], userId: string): Promise<Machine[]> {
    const principal = await this.principalOf(userId);
    return this.toMachines(rows.filter((r) => r.ownerId === principal));
  }

  private async own(machineId: string, userId: string): Promise<MachineRow> {
    const [row] = /^[0-9a-f-]{36}$/i.test(machineId)
      ? await this.db.select().from(machines).where(eq(machines.id, machineId))
      : [];
    if (!row) throw notFound('Machine not found: it may have been removed.');
    if (row.userId !== userId) throw forbidden('Only the machine itself reports for it.');
    return row;
  }

  private async toMachines(rows: MachineRow[]): Promise<Machine[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const busy = await this.db
      .select({ machineId: sessions.machineId, n: sql<number>`count(*)::int` })
      .from(sessions)
      .where(and(inArray(sessions.machineId, ids), eq(sessions.status, 'active')))
      .groupBy(sessions.machineId);
    const keys = await this.db
      .select({ userId: apiKeys.userId, name: apiKeys.name })
      .from(apiKeys)
      .where(
        inArray(
          apiKeys.userId,
          rows.map((r) => r.userId),
        ),
      );
    const owners = await this.db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(
        inArray(
          users.id,
          rows.map((r) => r.ownerId),
        ),
      );
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      platform: r.platform,
      slots: r.slots,
      running: busy.find((b) => b.machineId === r.id)?.n ?? 0,
      // Older agentd versions don't say which agent works.
      agents: r.agents.map((a) => ({ ...a, works: a.works ?? false })),
      repos: r.repos,
      online: now - r.lastSeenAt.getTime() < ONLINE_MS,
      lastSeenAt: r.lastSeenAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      keyName: keys.find((k) => k.userId === r.userId)?.name ?? null,
      ownerId: r.ownerId,
      ownerName: owners.find((o) => o.id === r.ownerId)?.name ?? null,
      access: r.access,
      connectorVersion: r.connectorVersion,
      scope: r.orgId ? 'organization' : 'workspace',
    }));
  }
}
