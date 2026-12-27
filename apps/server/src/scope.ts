import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Db } from './db/client.js';
import { canAdministerOrg } from '@kovan/shared';
import { apiKeys, orgMembers, users, workspaces } from './db/schema.js';
import { forbidden, notFound } from './errors.js';

/**
 * What an integration (API key, webhook, machine) belongs to: one workspace, or a whole
 * organization, whose workspaces it covers, those made later too.
 */
export type Scope = { workspaceId: string } | { orgId: string };

export const isOrg = (scope: Scope): scope is { orgId: string } => 'orgId' in scope;

/** The rows of a table that belong to this scope. */
export function inScope(table: { workspaceId: PgColumn; orgId: PgColumn }, scope: Scope): SQL {
  return isOrg(scope) ? eq(table.orgId, scope.orgId) : eq(table.workspaceId, scope.workspaceId);
}

/** "workspace" or "organization", as people read it in messages. */
export const scopeWord = (scope: Scope) => (isOrg(scope) ? 'An organization' : 'A workspace');

export async function orgWorkspaceIds(db: Db, orgId: string): Promise<string[]> {
  const rows = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.orgId, orgId));
  return rows.map((r) => r.id);
}

export async function orgOfWorkspace(db: Db, workspaceId: string): Promise<string | null> {
  const [row] = await db
    .select({ orgId: workspaces.orgId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return row?.orgId ?? null;
}

export interface ActingPrincipal {
  id: string;
  /** API-key containment; both null for a person or agent acting as themselves. */
  workspaceId: string | null;
  orgId: string | null;
}

/**
 * The identity a caller acts as in project/org authorization. Service credentials act for their
 * creator, but carry their key's workspace/org containment with them so that acting-as never
 * escapes what the key itself was issued for.
 */
export async function actingPrincipal(db: Db, userId: string): Promise<ActingPrincipal | null> {
  const [user] = await db.select({ kind: users.kind }).from(users).where(eq(users.id, userId));
  if (user?.kind === 'human' || user?.kind === 'agent')
    return { id: userId, workspaceId: null, orgId: null };
  if (user?.kind !== 'service') return null;
  const [key] = await db
    .select({
      createdBy: apiKeys.createdBy,
      workspaceId: apiKeys.workspaceId,
      orgId: apiKeys.orgId,
    })
    .from(apiKeys)
    .where(eq(apiKeys.userId, userId));
  return key?.createdBy
    ? { id: key.createdBy, workspaceId: key.workspaceId, orgId: key.orgId }
    : null;
}

/** Only an organization's owners/admins set up its integrations; others get 404 or 403. */
export async function requireOrgAdmin(db: Db, orgId: string, userId: string): Promise<void> {
  const [row] = /^[0-9a-f-]{36}$/i.test(orgId)
    ? await db
        .select({ role: orgMembers.role })
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)))
    : [];
  if (!row) throw notFound('Organization not found');
  if (!canAdministerOrg(row.role))
    throw forbidden('Only the organization’s owners or admins can do this');
}

/** The workspaces of an organization this person (or key) is a member of. */
export async function visibleOrgWorkspaces(
  db: Db,
  orgId: string,
  memberWorkspaces: string[],
): Promise<string[]> {
  if (memberWorkspaces.length === 0) return [];
  const rows = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.orgId, orgId), inArray(workspaces.id, memberWorkspaces)));
  return rows.map((r) => r.id);
}
