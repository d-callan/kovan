import { z } from 'zod';

/** Transcripts are kept this long unless the org says otherwise. */
export const DEFAULT_RETENTION_DAYS = 90;
export const MAX_RETENTION_DAYS = 3650;

export const ORG_ROLES = ['owner', 'admin', 'member', 'collaborator'] as const;
export const OrgRoleSchema = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof OrgRoleSchema>;

/** Organization roles that carry full lab membership rather than guest/project-only access. */
export const FULL_ORG_ROLES = ['owner', 'admin', 'member'] as const satisfies readonly OrgRole[];
export type FullOrgRole = (typeof FULL_ORG_ROLES)[number];
export const isFullOrgRole = (role: OrgRole | null | undefined): role is FullOrgRole =>
  role === 'owner' || role === 'admin' || role === 'member';

/** Owners and admins administer the organization; collaborators and ordinary members do not. */
export const canAdministerOrg = (role: OrgRole | null | undefined): boolean =>
  role === 'owner' || role === 'admin';

export const OrgSettingsSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: OrgRoleSchema,
  /** How long session transcripts are kept before they are deleted for good. */
  transcriptRetentionDays: z.number().int(),
  /** Workspace whose repository stores pre-project experiment directories; null disables experiments. */
  experimentsWorkspaceId: z.string().nullable(),
});
export type OrgSettings = z.infer<typeof OrgSettingsSchema>;

export const UpdateOrgSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    transcriptRetentionDays: z.number().int().min(1).max(MAX_RETENTION_DAYS),
    experimentsWorkspaceId: z.string().uuid().nullable(),
  })
  .partial();
export type UpdateOrg = z.infer<typeof UpdateOrgSchema>;

export const OrgMemberSchema = z.object({
  orgId: z.string(),
  userId: z.string(),
  name: z.string(),
  githubLogin: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  email: z.string().nullable(),
  role: OrgRoleSchema,
  createdAt: z.string(),
});
export type OrgMember = z.infer<typeof OrgMemberSchema>;

export const ORG_INVITE_ROLES = ['owner', 'admin', 'member'] as const;
export const OrgInviteRoleSchema = z.enum(ORG_INVITE_ROLES);
export type OrgInviteRole = z.infer<typeof OrgInviteRoleSchema>;

export const CreateOrgInviteSchema = z
  .object({
    githubLogin: z
      .string()
      .trim()
      .regex(/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i, 'Not a valid GitHub username')
      .optional(),
    email: z.string().trim().email().optional(),
    role: OrgInviteRoleSchema.default('member'),
    expiresInDays: z.number().int().min(1).max(90).default(14),
  })
  .refine((v) => v.githubLogin || v.email, 'Give a GitHub username or an email');

export const OrgInviteSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  githubLogin: z.string().nullable(),
  email: z.string().nullable(),
  role: OrgInviteRoleSchema,
  invitedBy: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  link: z.string().nullable().optional(),
});
export type OrgInvite = z.infer<typeof OrgInviteSchema>;

export interface OrgInviteLookup {
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  organizationName: string;
  inviterName: string | null;
  role: OrgInviteRole;
  sentTo: string;
  expiresAt: string;
}

/** One line of an org's audit log. */
export const AuditEntrySchema = z.object({
  id: z.string(),
  workspaceId: z.string().nullable(),
  actorId: z.string().nullable(),
  actorName: z.string(),
  /** Dotted name: "member.role_changed", "org.retention_changed"… */
  action: z.string(),
  target: z.string().nullable(),
  meta: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).nullable(),
  createdAt: z.string(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

const AUDIT_LABELS: Record<string, string> = {
  'auth.signed_in': 'signed in',
  'auth.signed_out': 'signed out',
  'org.created': 'created the organization',
  'org.renamed': 'renamed the organization',
  'org.retention_changed': 'changed transcript retention',
  'org.experiments_changed': 'changed the experiments repository',
  'org.member_role_changed': 'changed the organization role of',
  'org.member_removed': 'removed organization member',
  'org.member_left': 'left organization',
  'org.invite_created': 'invited a member to organization',
  'org.invite_revoked': 'revoked an organization invite for',
  'org.invite_accepted': 'joined organization',
  'workspace.created': 'created workspace',
  'workspace.updated': 'changed settings of workspace',
  'workspace.deleted': 'deleted workspace',
  'member.added': 'added',
  'member.role_changed': 'changed the role of',
  'member.removed': 'removed',
  'member.left': 'left workspace',
  'invite.created': 'invited',
  'invite.revoked': 'revoked the invite for',
  'invite.accepted': 'joined with an invite link:',
  'agent.created': 'added AI teammate',
  'agent.updated': 'changed AI teammate',
  'agent.deleted': 'removed AI teammate',
  'api_key.created': 'created API key',
  'api_key.revoked': 'revoked API key',
  'webhook.created': 'added webhook',
  'webhook.deleted': 'removed webhook',
  'machine.removed': 'removed machine',
  'project.created': 'created project',
  'project.updated': 'changed project',
  'project.invite_created': 'invited a collaborator to project',
  'project.invite_revoked': 'revoked a project invite for',
  'project.invite_accepted': 'joined project',
  'project.participant_removed': 'removed a project participant',
  'project.participant_left': 'left project',
  'experiment.created': 'started experiment',
  'experiment.updated': 'changed experiment',
  'experiment.archived': 'archived experiment',
  'experiment.reopened': 'reopened experiment',
  'experiment.participant_added': 'added an experiment participant',
  'experiment.participant_removed': 'removed an experiment participant',
  'experiment.participant_left': 'left experiment',
};

/** The action in words, for the log: "changed the role of". Unknown actions read as their name. */
export const auditLabel = (action: string): string => AUDIT_LABELS[action] ?? action;
