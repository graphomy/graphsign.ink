import { SigningClient } from '../services/signing-client.js';
import { Hono } from 'hono';
import type { PrismaClient } from '@graphsign/db';
import { getDbClient } from '../utils/db.js';
import { WorkflowService } from '../services/workflow-service.js';
import type { AuditService } from '../services/audit-service.js';
import { PrismaAuditService } from '../services/audit-service.js';
import type { MailerService } from '../services/mailer-service.js';
import { createMailerService } from '../services/mailer-service.js';
import { jwtAuth } from '../middleware/jwt-auth.js';
import {
  submitReviewSchema,
  reviewDecisionSchema,
  sendAgreementSchema,
  cancelAgreementSchema,
  sendReminderSchema,
} from '../validators/workflow-validators.js';
import { BadRequestError } from '../utils/errors.js';
import { enforceTenantActiveStatus } from '../middleware/tenant-status-middleware.js';
import { createRateLimiter } from '../middleware/rate-limiter.js';
import type { Env } from '../index.js';

export interface WorkflowDeps {
  prisma?: PrismaClient;
  audit?: AuditService;
  mailer?: MailerService;
  workflowService?: WorkflowService;
}

export function createWorkflowRoutes(deps?: WorkflowDeps) {
  const workflow = new Hono<{ Bindings: Env }>();

  workflow.use('/*', createRateLimiter(100, 60_000));

  function getServices(c: any) {
    if (deps?.workflowService) return { service: deps.workflowService };

    const prisma = getDbClient(c, deps?.prisma);

    const audit = deps?.audit || new PrismaAuditService(prisma);
    const mailer =
      deps?.mailer ||
      createMailerService(
        {
          RESEND_API_KEY: c.env?.RESEND_API_KEY,
          EMAIL_FROM: c.env?.EMAIL_FROM,
          WEB_URL: c.env?.WEB_URL,
        },
        prisma,
      );

    const service = new WorkflowService(
      prisma,
      audit,
      mailer,
      undefined,
      undefined,
      new SigningClient(c.env?.SIGNING_SERVICE_URL, c.env?.SIGNING_SERVICE_TOKEN),
    );
    return { service };
  }

  // All agreement workflow routes require authentication & tenant status check
  workflow.use('/*', jwtAuth());
  workflow.use('/*', enforceTenantActiveStatus());

  /**
   * POST /api/v1/agreements/:id/review/submit
   * INK-87: Submit document for review
   */
  workflow.post('/:id/review/submit', async (c) => {
    const agreementId = c.req.param('id');
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
    const parseResult = submitReviewSchema.safeParse(body);

    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues.map((e) => e.message).join(', '));
    }

    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.submitForReview(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
      parseResult.data,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * POST /api/v1/agreements/:id/review/retract
   * INK-268: Retract document from review back to draft state
   */
  workflow.post('/:id/review/retract', async (c) => {
    const agreementId = c.req.param('id');
    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.retractReview(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * POST /api/v1/agreements/:id/review/approve
   * INK-88: Approve document
   */
  workflow.post('/:id/review/approve', async (c) => {
    const agreementId = c.req.param('id');
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
    const parseResult = reviewDecisionSchema.safeParse({ ...body, decision: 'APPROVE' });

    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues.map((e) => e.message).join(', '));
    }

    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.approveAgreement(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
      parseResult.data,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * POST /api/v1/agreements/:id/review/reject
   * INK-89: Reject document
   */
  workflow.post('/:id/review/reject', async (c) => {
    const agreementId = c.req.param('id');
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
    const parseResult = reviewDecisionSchema.safeParse({ ...body, decision: 'REJECT' });

    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues.map((e) => e.message).join(', '));
    }

    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.rejectAgreement(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
      parseResult.data,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * POST /api/v1/agreements/:id/send
   * INK-90, INK-91, INK-92: Send agreement for signature
   */
  workflow.post('/:id/send', async (c) => {
    const agreementId = c.req.param('id');
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
    const parseResult = sendAgreementSchema.safeParse(body);

    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues.map((e) => e.message).join(', '));
    }

    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.sendForSignature(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
      parseResult.data,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * POST /api/v1/agreements/:id/cancel
   * INK-95: Cancel / Void agreement
   */
  workflow.post('/:id/cancel', async (c) => {
    const agreementId = c.req.param('id');
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
    const parseResult = cancelAgreementSchema.safeParse(body);

    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues.map((e) => e.message).join(', '));
    }

    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.cancelAgreement(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
      parseResult.data,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * POST /api/v1/agreements/:id/remind
   * INK-108: Send manual reminder to pending signers
   */
  workflow.post('/:id/remind', async (c) => {
    const agreementId = c.req.param('id');
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
    const parseResult = sendReminderSchema.safeParse(body);

    if (!parseResult.success) {
      throw new BadRequestError(parseResult.error.issues.map((e) => e.message).join(', '));
    }

    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.sendManualReminder(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
      parseResult.data,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * GET /api/v1/agreements/:id/notifications
   * INK-113: Get delivery tracking & notification history
   */
  workflow.get('/:id/notifications', async (c) => {
    const agreementId = c.req.param('id');
    const userPayload = c.get('userPayload') as any;
    const { service } = getServices(c);

    const result = await service.getAgreementNotificationHistory(
      {
        userId: userPayload?.sub || 'unknown',
        userEmail: userPayload?.email,
        userName: userPayload?.name,
        organisationId: userPayload?.orgId || 'default-org-id',
        role: userPayload?.role || 'user',
        ipAddress: c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip'),
        userAgent: c.req.header('user-agent'),
      },
      agreementId,
    );

    return c.json({ success: true, data: result });
  });

  /**
   * POST /api/v1/agreements/cron/check-expired
   * INK-95, INK-108, INK-112: Process expirations, warnings, and policy reminders
   */
  workflow.post('/cron/check-expired', async (c) => {
    const { service } = getServices(c);
    const result = await service.processAutomatedRemindersAndExpirations();
    return c.json({ success: true, data: result });
  });

  return workflow;
}
