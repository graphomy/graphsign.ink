import { Hono } from 'hono';
import type { PrismaClient } from '@graphsign/db';
import { getDbClient } from '../utils/db.js';
import {
  createOrganisationSchema,
  inviteMemberSchema,
  acceptInvitationSchema,
  updateBrandingSchema,
  updateOrganisationSettingsSchema,
  updateComplianceSettingsSchema,
  updateNotificationSettingsSchema,
  suspendOrganisationSchema,
  createTeamSchema,
  addTeamMemberSchema,
  createCustomRoleSchema,
  updateMemberRoleSchema,
  addDomainSchema,
  switchOrganisationSchema,
  auditLogQuerySchema,
  auditLogExportSchema,
  updateMemberStatusSchema,
  upgradeToTeamsSchema,
  updateDomainOnboardingPolicySchema,
  reviewJoinRequestSchema,
  superAdminAssignAdminSchema,
} from '../validators/organisation-validators.js';
import { OrganisationService } from '../services/organisation-service.js';
import type { MailerService } from '../services/mailer-service.js';
import { createMailerService } from '../services/mailer-service.js';
import type { AuditService } from '../services/audit-service.js';
import { PrismaAuditService } from '../services/audit-service.js';
import { AppError, ValidationError } from '../utils/errors.js';
import { createRateLimiter } from '../middleware/rate-limiter.js';
import { jwtAuth } from '../middleware/jwt-auth.js';
import { enforceTenantActiveStatus } from '../middleware/tenant-status-middleware.js';
import { requirePermission, requireRole } from '../middleware/rbac-middleware.js';
import { signJwt } from '../utils/jwt.js';
import { isSuperAdmin } from '../config/roles.js';
import type { Env } from '../index.js';

export interface OrganisationDeps {
  prisma?: PrismaClient;
  mailer?: MailerService;
  audit?: AuditService;
  organisationService?: OrganisationService;
}

/**
 * Organisation router factory providing endpoints for INK-49 through INK-60.
 */
export function createOrganisationRoutes(deps?: OrganisationDeps) {
  const orgs = new Hono<{ Bindings: Env }>();

  orgs.use('/*', createRateLimiter(100, 60_000));

  function getService(c: any): OrganisationService {
    if (deps?.organisationService) {
      return deps.organisationService;
    }

    let db = getDbClient(c, deps?.prisma);

    let mailer = deps?.mailer;
    if (!mailer) {
      mailer = createMailerService(c.env ?? {});
    }

    let audit = deps?.audit;
    if (!audit) {
      audit = new PrismaAuditService(db);
    }

    return new OrganisationService(db, audit, mailer);
  }

  /**
   * Public invitation endpoints
   */
  orgs.get('/invitations/details/:token', async (c) => {
    const token = c.req.param('token');
    const service = getService(c);
    const details = await service.getInvitationDetails(token);
    return c.json(details);
  });

  orgs.post('/invitations/accept', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ValidationError('Request body is required.');

    const parsed = acceptInvitationSchema.safeParse(body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ValidationError(firstError?.message ?? 'Invalid input.', {
        field: firstError?.path.join('.') ?? 'unknown',
        issue: firstError?.message ?? 'validation_failed',
      });
    }

    const service = getService(c);
    const result = await service.acceptInvitation(parsed.data);
    return c.json(result);
  });

  /**
   * INK-49: Create organisation
   */
  orgs.post('/', jwtAuth(), async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ValidationError('Request body is required.');

    const parsed = createOrganisationSchema.safeParse(body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ValidationError(firstError?.message ?? 'Invalid input.', {
        field: firstError?.path.join('.') ?? 'unknown',
        issue: firstError?.message ?? 'validation_failed',
      });
    }

    const payload = c.get('userPayload');
    const service = getService(c);
    const organisation = await service.createOrganisation(parsed.data, payload?.sub);

    return c.json(
      {
        id: organisation.id,
        name: organisation.name,
        slug: organisation.slug,
        status: organisation.status,
        createdAt: organisation.createdAt.toISOString(),
      },
      201,
    );
  });

  /**
   * INK-59: Multi-tenant Organisation Switching & Listing
   */
  orgs.get('/my-organisations', jwtAuth(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const list = await service.getUserOrganisations(payload.sub);
    return c.json(list);
  });

  orgs.post('/switch', jwtAuth(), async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ValidationError('Request body is required.');

    const parsed = switchOrganisationSchema.safeParse(body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ValidationError(firstError?.message ?? 'Invalid input.');
    }

    const payload = c.get('userPayload');
    const service = getService(c);
    const userOrgs = await service.getUserOrganisations(payload.sub);
    const targetOrg = userOrgs.find((o) => o.id === parsed.data.targetOrganisationId);

    if (!targetOrg) {
      throw new AppError('FORBIDDEN', 'You do not have access to the target organisation.', 403);
    }

    // Issue updated JWT with new org context
    const jwtSecret = c.env?.JWT_SECRET || process.env.JWT_SECRET;
    const token = await signJwt(
      {
        sub: payload.sub,
        orgId: targetOrg.id,
        email: payload.email,
        role: targetOrg.role,
        jti: crypto.randomUUID(),
      },
      jwtSecret,
    );

    c.header('Set-Cookie', `graphsign_session=${token}; HttpOnly; Path=/; SameSite=Strict; Secure`);

    return c.json({
      token,
      organisationId: targetOrg.id,
      organisationName: targetOrg.name,
      role: targetOrg.role,
      message: `Switched active workspace to ${targetOrg.name}.`,
    });
  });

  /**
   * Protected Organisation Administration Endpoints
   */

  // GET /api/v1/organisations/me
  orgs.get('/me', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const org = await service.getOrganisationById(payload.orgId);

    return c.json({
      id: org.id,
      name: org.name,
      slug: org.slug,
      status: org.status,
      planType: org.planType || 'individual',
      sessionTimeoutMinutes: org.sessionTimeoutMinutes,
      mfaRequired: org.mfaRequired,
      mfaRequiredRoles: org.mfaRequiredRoles,
      createdAt: org.createdAt.toISOString(),
    });
  });

  // POST /api/v1/organisations/me/upgrade-to-teams
  orgs.post('/me/upgrade-to-teams', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = upgradeToTeamsSchema.safeParse(body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ValidationError(firstError?.message ?? 'Invalid upgrade data.');
    }

    const payload = c.get('userPayload');
    const service = getService(c);
    const updated = await service.upgradeToTeams(
      payload.orgId,
      payload.sub,
      parsed.data.companyName,
    );

    const jwtSecret = c.env?.JWT_SECRET || process.env.JWT_SECRET;
    const assignedRole = isSuperAdmin(payload.email) ? 'super_admin' : 'org_admin';
    const token = await signJwt(
      {
        sub: payload.sub,
        orgId: updated.id,
        email: payload.email,
        role: assignedRole,
        jti: crypto.randomUUID(),
      },
      jwtSecret,
    );

    c.header('Set-Cookie', `graphsign_session=${token}; HttpOnly; Path=/; SameSite=Strict; Secure`);

    return c.json({
      token,
      organisationId: updated.id,
      organisationName: updated.name,
      planType: updated.planType,
      role: assignedRole,
      message: 'Workspace successfully upgraded to Teams plan.',
    });
  });

  // INK-50: PATCH /api/v1/organisations/me/settings
  orgs.patch(
    '/me/settings',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('organisation:manage'),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = updateOrganisationSettingsSchema.safeParse(body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ValidationError(firstError?.message ?? 'Invalid input.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const updated = await service.updateSettings(payload.orgId, payload.sub, parsed.data);

      return c.json({
        id: updated.id,
        name: updated.name,
        sessionTimeoutMinutes: updated.sessionTimeoutMinutes,
        mfaRequired: updated.mfaRequired,
        message: 'Organisation settings updated successfully.',
      });
    },
  );

  // INK-51: DELETE /api/v1/organisations/me (Soft delete)
  orgs.delete(
    '/me',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('organisation:manage'),
    async (c) => {
      const payload = c.get('userPayload');
      const service = getService(c);
      await service.deleteOrganisation(payload.orgId, payload.sub);

      return c.json({
        message: 'Organisation soft-deleted successfully. Retained for 30 days.',
      });
    },
  );

  // INK-57: GET & PUT branding
  orgs.get('/me/branding', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const org = await service.getOrganisationById(payload.orgId);

    return c.json({
      logoUrl: org.logoUrl,
      primaryColor: org.primaryColor,
      secondaryColor: org.secondaryColor,
      companyAddress: org.companyAddress,
      defaultSenderName: org.defaultSenderName,
      emailFooterText: org.emailFooterText,
    });
  });

  orgs.put(
    '/me/branding',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('branding:manage'),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = updateBrandingSchema.safeParse(body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ValidationError(firstError?.message ?? 'Invalid input.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const updated = await service.updateBranding(payload.orgId, payload.sub, parsed.data);

      return c.json({
        logoUrl: updated.logoUrl,
        primaryColor: updated.primaryColor,
        secondaryColor: updated.secondaryColor,
        companyAddress: updated.companyAddress,
        defaultSenderName: updated.defaultSenderName,
        emailFooterText: updated.emailFooterText,
        message: 'Organisation branding updated successfully.',
      });
    },
  );

  // INK-114: GET & PATCH notification trigger settings
  orgs.get('/me/notifications', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const settings = await service.getNotificationSettings(payload.orgId);
    return c.json(settings);
  });

  orgs.patch(
    '/me/notifications',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('organisation:manage'),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = updateNotificationSettingsSchema.safeParse(body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ValidationError(firstError?.message ?? 'Invalid input.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const updated = await service.updateNotificationSettings(
        payload.orgId,
        payload.sub,
        parsed.data,
      );

      return c.json({
        ...updated,
        message: 'Notification trigger settings updated successfully.',
      });
    },
  );

  // GET /api/v1/organisations/me/usage
  orgs.get('/me/usage', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const summary = await service.getUsageSummary(payload.orgId);

    if (summary.isStorageNearLimit) {
      c.header('X-Quota-Warning', 'Storage usage exceeds 80% of allocated quota.');
    }

    return c.json(summary);
  });

  // INK-58: GET /api/v1/organisations/me/audit-logs (Paginated audit logs)
  orgs.get(
    '/me/audit-logs',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('audit:read'),
    async (c) => {
      const queryParams = c.req.query();
      const parsed = auditLogQuerySchema.safeParse(queryParams);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters for audit log filter.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const result = await service.getAuditLogs(payload.orgId, parsed.data);

      return c.json(result);
    },
  );

  // INK-286 (FR-014.006): GET /api/v1/organisations/me/audit-logs/export
  orgs.get(
    '/me/audit-logs/export',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('audit:read'),
    async (c) => {
      const queryParams = c.req.query();
      const parsed = auditLogExportSchema.safeParse(queryParams);
      if (!parsed.success) {
        throw new ValidationError('Invalid query parameters for audit log export.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const result = await service.exportAuditLogs(payload.orgId, parsed.data);

      c.header('Content-Type', result.contentType);
      c.header('Content-Disposition', `attachment; filename="${result.filename}"`);
      return c.body(result.data, 200);
    },
  );

  // GET & PUT compliance
  orgs.get('/me/compliance', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const org = await service.getOrganisationById(payload.orgId);

    return c.json({
      allowedEsignStandards: org.allowedEsignStandards,
      requireReauthBeforeSigning: org.requireReauthBeforeSigning,
      signatureReasonRequired: org.signatureReasonRequired,
      documentRetentionDays: org.documentRetentionDays,
      preferredSigningAlgorithm: (org as any).preferredSigningAlgorithm || 'ML_DSA_65',
      preferredTsaProvider: (org as any).preferredTsaProvider || 'BEATQUANTUM_CNSA',
    });
  });

  orgs.put(
    '/me/compliance',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('compliance:manage'),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = updateComplianceSettingsSchema.safeParse(body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ValidationError(firstError?.message ?? 'Invalid input.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const updated = await service.updateComplianceSettings(
        payload.orgId,
        payload.sub,
        parsed.data,
      );

      return c.json({
        allowedEsignStandards: updated.allowedEsignStandards,
        requireReauthBeforeSigning: updated.requireReauthBeforeSigning,
        signatureReasonRequired: updated.signatureReasonRequired,
        documentRetentionDays: updated.documentRetentionDays,
        preferredSigningAlgorithm: (updated as any).preferredSigningAlgorithm || 'ML_DSA_65',
        preferredTsaProvider: (updated as any).preferredTsaProvider || 'BEATQUANTUM_CNSA',
        message: 'Compliance settings updated successfully.',
      });
    },
  );

  /**
   * INK-52 & INK-53: Team Management Endpoints
   */
  orgs.get('/teams', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const teams = await service.listTeams(payload.orgId);
    return c.json(teams);
  });

  orgs.post(
    '/teams',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('teams:manage'),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = createTeamSchema.safeParse(body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ValidationError(firstError?.message ?? 'Invalid input.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const team = await service.createTeam(payload.orgId, payload.sub, parsed.data);

      return c.json(team, 201);
    },
  );

  orgs.post('/teams/:id/members', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const teamId = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ValidationError('Request body is required.');

    const parsed = addTeamMemberSchema.safeParse(body);
    if (!parsed.success) throw new ValidationError('Invalid user ID.');

    const payload = c.get('userPayload');
    const service = getService(c);
    await service.addTeamMember(payload.orgId, teamId, payload.sub, parsed.data.userId);

    return c.json({ message: 'Team member added successfully.' }, 201);
  });

  orgs.delete('/teams/:id/members/:userId', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const teamId = c.req.param('id');
    const userId = c.req.param('userId');
    const payload = c.get('userPayload');
    const service = getService(c);
    await service.removeTeamMember(payload.orgId, teamId, payload.sub, userId);

    return c.json({ message: 'Team member removed successfully.' });
  });

  /**
   * INK-54 & INK-55: Roles & Custom Roles Endpoints
   */
  orgs.patch(
    '/members/:userId/role',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('roles:manage'),
    async (c) => {
      const targetUserId = c.req.param('userId');
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = updateMemberRoleSchema.safeParse(body);
      if (!parsed.success) throw new ValidationError('Invalid role payload.');

      const payload = c.get('userPayload');
      const service = getService(c);
      await service.updateMemberRole(
        payload.orgId,
        payload.sub,
        targetUserId,
        parsed.data.role,
        (body as any).password,
      );

      return c.json({ message: 'Member role updated successfully.' });
    },
  );

  // INK-318: GET /api/v1/organisations/me/admins (List active workspace admins for contact)
  orgs.get('/me/admins', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const admins = await service.getAdmins(payload.orgId);
    return c.json(admins);
  });

  // INK-318: PATCH /api/v1/organisations/me/onboarding-policy (Configure domain onboarding policy)
  orgs.patch(
    '/me/onboarding-policy',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requireRole(['org_admin', 'super_admin']),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = updateDomainOnboardingPolicySchema.safeParse(body);
      if (!parsed.success) {
        throw new ValidationError(
          'Invalid policy. Must be admin_approval, automatic, or disabled.',
        );
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const updated = await service.updateDomainOnboardingPolicy(
        payload.orgId,
        payload.sub,
        parsed.data.policy,
      );

      return c.json({
        domainOnboardingPolicy: updated.domainOnboardingPolicy,
        message: 'Domain onboarding policy updated successfully.',
      });
    },
  );

  // INK-318: GET /api/v1/organisations/me/join-requests (List pending join requests)
  orgs.get(
    '/me/join-requests',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requireRole(['org_admin', 'super_admin']),
    async (c) => {
      const payload = c.get('userPayload');
      const service = getService(c);
      const requests = await service.listJoinRequests(payload.orgId);
      return c.json(requests);
    },
  );

  // INK-318: POST /api/v1/organisations/me/join-requests/:id/review (Approve or reject join request)
  orgs.post(
    '/me/join-requests/:id/review',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requireRole(['org_admin', 'super_admin']),
    async (c) => {
      const requestId = c.req.param('id');
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = reviewJoinRequestSchema.safeParse(body);
      if (!parsed.success)
        throw new ValidationError('Invalid decision. Must be approve or reject.');

      const payload = c.get('userPayload');
      const service = getService(c);
      const result = await service.reviewJoinRequest(
        payload.orgId,
        payload.sub,
        requestId,
        parsed.data.decision,
      );

      return c.json({
        status: result.status,
        message: `Join request ${parsed.data.decision}d successfully.`,
      });
    },
  );

  // INK-286 (FR-014.001): GET /api/v1/organisations/me/members (List active organisation members)
  orgs.get('/me/members', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const members = await service.listMembers(payload.orgId);
    return c.json(members);
  });

  // INK-286 (FR-014.001): DELETE /api/v1/organisations/me/members/:userId (Remove member from organisation)
  orgs.delete(
    '/me/members/:userId',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('roles:manage'),
    async (c) => {
      const targetUserId = c.req.param('userId');
      const payload = c.get('userPayload');
      const service = getService(c);
      await service.removeMember(payload.orgId, payload.sub, targetUserId);
      return c.json({ message: 'Member removed from organisation successfully.' });
    },
  );

  // INK-286 (FR-014.001): PATCH /api/v1/organisations/me/members/:userId/status (Deactivate or reactivate member)
  orgs.patch(
    '/me/members/:userId/status',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('roles:manage'),
    async (c) => {
      const targetUserId = c.req.param('userId');
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = updateMemberStatusSchema.safeParse(body);
      if (!parsed.success) {
        throw new ValidationError('Invalid status payload. Must be "active" or "suspended".');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const updated = await service.updateMemberStatus(
        payload.orgId,
        payload.sub,
        targetUserId,
        parsed.data.status,
      );

      return c.json(updated);
    },
  );

  orgs.get('/roles', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const roles = await service.listCustomRoles(payload.orgId);
    return c.json(roles);
  });

  orgs.post(
    '/roles',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('roles:manage'),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = createCustomRoleSchema.safeParse(body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ValidationError(firstError?.message ?? 'Invalid custom role data.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const customRole = await service.createCustomRole(payload.orgId, payload.sub, parsed.data);

      return c.json(customRole, 201);
    },
  );

  /**
   * INK-56: Invitations Endpoints
   */
  orgs.post('/invitations', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body) throw new ValidationError('Request body is required.');

    const parsed = inviteMemberSchema.safeParse(body);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0];
      throw new ValidationError(firstError?.message ?? 'Invalid input.');
    }

    const payload = c.get('userPayload');
    const service = getService(c);
    const invitation = await service.inviteMember(payload.orgId, payload.sub, parsed.data);

    return c.json(
      {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt.toISOString(),
        message: 'Member invitation sent successfully.',
      },
      201,
    );
  });

  orgs.get('/invitations', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const list = await service.listInvitations(payload.orgId);

    return c.json(
      list.map((item) => ({
        id: item.id,
        email: item.email,
        role: item.role,
        status: item.status,
        createdAt: item.createdAt.toISOString(),
        expiresAt: item.expiresAt.toISOString(),
      })),
    );
  });

  orgs.delete('/invitations/:id', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const invitationId = c.req.param('id');
    const payload = c.get('userPayload');
    const service = getService(c);
    await service.revokeInvitation(payload.orgId, invitationId, payload.sub);

    return c.json({ message: 'Invitation revoked successfully.' });
  });

  orgs.post('/invitations/:id/resend', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const invitationId = c.req.param('id');
    const payload = c.get('userPayload');
    const service = getService(c);
    const updated = await service.resendInvitation(payload.orgId, invitationId, payload.sub);

    return c.json({
      id: updated.id,
      email: updated.email,
      role: updated.role,
      status: updated.status,
      expiresAt: updated.expiresAt.toISOString(),
      message: 'Invitation resent successfully.',
    });
  });

  /**
   * INK-60: Domain Verification Endpoints
   */
  orgs.get('/domains', jwtAuth(), enforceTenantActiveStatus(), async (c) => {
    const payload = c.get('userPayload');
    const service = getService(c);
    const domains = await service.listDomains(payload.orgId);
    return c.json(domains);
  });

  orgs.post(
    '/domains',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requireRole(['org_admin', 'super_admin']),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = addDomainSchema.safeParse(body);
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        throw new ValidationError(firstError?.message ?? 'Invalid domain name.');
      }

      const payload = c.get('userPayload');
      const service = getService(c);
      const domainRecord = await service.addDomain(payload.orgId, payload.sub, parsed.data);

      return c.json(domainRecord, 201);
    },
  );

  orgs.post(
    '/domains/:id/verify',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requireRole(['org_admin', 'super_admin']),
    async (c) => {
      const domainId = c.req.param('id');
      const payload = c.get('userPayload');
      const service = getService(c);
      const verified = await service.verifyDomain(payload.orgId, domainId, payload.sub);

      return c.json({
        id: verified.id,
        domain: verified.domain,
        status: verified.status,
        verifiedAt: verified.verifiedAt?.toISOString(),
        message: 'Domain verification successful.',
      });
    },
  );

  orgs.delete(
    '/domains/:id',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requireRole(['org_admin', 'super_admin']),
    async (c) => {
      const domainId = c.req.param('id');
      const payload = c.get('userPayload');
      const service = getService(c);
      await service.removeDomain(payload.orgId, domainId, payload.sub);

      return c.json({ message: 'Domain removed successfully.' });
    },
  );

  /**
   * System Super Admin Endpoints
   */
  orgs.post(
    '/admin/organisations/:id/assign-admin',
    jwtAuth(),
    requireRole(['super_admin']),
    async (c) => {
      const orgId = c.req.param('id');
      const body = await c.req.json().catch(() => null);
      if (!body) throw new ValidationError('Request body is required.');

      const parsed = superAdminAssignAdminSchema.safeParse(body);
      if (!parsed.success) throw new ValidationError('Invalid target user ID.');

      const payload = c.get('userPayload');
      const service = getService(c);
      await service.superAdminAssignAdmin(orgId, payload.sub, parsed.data.userId);

      return c.json({ message: 'Administrator assigned successfully.' });
    },
  );

  orgs.post('/:id/suspend', jwtAuth(), requireRole(['super_admin']), async (c) => {
    const orgId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = suspendOrganisationSchema.safeParse(body);

    const payload = c.get('userPayload');
    const service = getService(c);
    const updated = await service.suspendOrganisation(orgId, payload.sub, parsed.data?.reason);

    return c.json({
      id: updated.id,
      status: updated.status,
      message: 'Organisation suspended successfully.',
    });
  });

  orgs.post('/:id/restore', jwtAuth(), requireRole(['super_admin']), async (c) => {
    const orgId = c.req.param('id');
    const payload = c.get('userPayload');
    const service = getService(c);
    const updated = await service.restoreOrganisation(orgId, payload.sub);

    return c.json({
      id: updated.id,
      status: updated.status,
      message: 'Organisation restored successfully.',
    });
  });

  return orgs;
}
