import { CreateOrgInviteSchema, OrgRoleSchema, type OrgInvite } from '@kovan/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth/guard.js';
import type { AppContext } from '../context.js';
import { t } from '../i18n/index.js';
import { actionMail } from '../mail.js';

const OrgParams = z.object({ id: z.string().uuid() });

export function registerOrganizationRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config, mailer, audit } = ctx;

  app.get('/api/orgs/:id/members', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = OrgParams.parse(req.params);
    return { members: await ctx.organizations.members(id, user.id) };
  });

  app.patch('/api/orgs/:id/members/:userId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, userId } = z
      .object({ id: z.string().uuid(), userId: z.string().uuid() })
      .parse(req.params);
    const { role } = z.object({ role: OrgRoleSchema }).parse(req.body);
    await ctx.organizations.changeRole(id, user.id, userId, role);
    for (const sessionId of await ctx.sessions.organizationAccessChanged(id, userId))
      ctx.hub.dropSession(userId, sessionId);
    await audit.record({
      orgId: id,
      actor: user,
      action: 'org.member_role_changed',
      target: userId,
      meta: { role },
      req,
    });
    return { ok: true };
  });

  app.delete('/api/orgs/:id/members/:userId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, userId } = z
      .object({ id: z.string().uuid(), userId: z.string().uuid() })
      .parse(req.params);
    const role = await ctx.organizations.removeMember(id, user.id, userId);
    for (const sessionId of await ctx.sessions.organizationAccessChanged(id, userId))
      ctx.hub.dropSession(userId, sessionId);
    await audit.record({
      orgId: id,
      actor: user,
      action: userId === user.id ? 'org.member_left' : 'org.member_removed',
      target: userId,
      meta: { role },
      req,
    });
    return { ok: true };
  });

  app.get('/api/orgs/:id/invites', async (req) => {
    const user = await requireUser(ctx, req);
    const { id } = OrgParams.parse(req.params);
    return { invites: await ctx.organizations.invites(id, user.id) };
  });

  app.post('/api/orgs/:id/invites', async (req, reply) => {
    const user = await requireUser(ctx, req);
    const { id } = OrgParams.parse(req.params);
    const body = CreateOrgInviteSchema.parse(req.body);
    const { invite, token } = await ctx.organizations.invite(id, user.id, body);
    const link = `${config.PUBLIC_URL}/join/?kind=org&t=${token}`;
    if (body.email) {
      const values = { name: user.name, role: body.role };
      await mailer.send(
        actionMail(
          body.email,
          t('{name} invited you to join an organization on Kovan', values),
          t(
            '{name} invited you to join their organization on Kovan as {role}. Full organization members can see every project in it.',
            values,
          ),
          t('See the organization invitation'),
          link,
          t,
        ),
      );
    }
    await audit.record({
      orgId: id,
      actor: user,
      action: 'org.invite_created',
      target: body.email ?? `@${body.githubLogin}`,
      meta: { role: body.role },
      req,
    });
    const shaped: OrgInvite = {
      id: invite.id,
      orgId: invite.orgId,
      githubLogin: invite.githubLogin,
      email: invite.email,
      role: invite.role,
      invitedBy: invite.invitedBy,
      createdAt: invite.createdAt.toISOString(),
      expiresAt: invite.expiresAt.toISOString(),
      link,
    };
    return reply.code(201).send({ invite: shaped });
  });

  app.delete('/api/orgs/:id/invites/:inviteId', async (req) => {
    const user = await requireUser(ctx, req);
    const { id, inviteId } = z
      .object({ id: z.string().uuid(), inviteId: z.string().uuid() })
      .parse(req.params);
    const revoked = await ctx.organizations.revokeInvite(id, inviteId, user.id);
    await audit.record({
      orgId: id,
      actor: user,
      action: 'org.invite_revoked',
      target: revoked.email ?? `@${revoked.githubLogin}`,
      req,
    });
    return { ok: true };
  });

  app.get('/api/org-invites/lookup', async (req) => {
    const { t: token = '' } = req.query as { t?: string };
    return await ctx.organizations.inviteLookup(token);
  });

  app.post('/api/org-invites/accept', async (req) => {
    const user = await requireUser(ctx, req);
    const { token } = z.object({ token: z.string().min(10).max(200) }).parse(req.body);
    const accepted = await ctx.organizations.acceptInvite(token, user.id);
    await audit.record({
      orgId: accepted.orgId,
      actor: user,
      action: 'org.invite_accepted',
      target: accepted.organizationName,
      meta: { role: accepted.role },
      req,
    });
    return accepted;
  });
}
