import { Hono } from 'hono';
import type { PrismaClient } from '@graphsign/db';
import { getDbClient } from '../utils/db.js';
import { AgreementService } from '../services/agreement-service.js';
import type { AuditService } from '../services/audit-service.js';
import { PrismaAuditService } from '../services/audit-service.js';
import { jwtAuth } from '../middleware/jwt-auth.js';
import {
  createUploadAgreementSchema,
  createScratchAgreementSchema,
  updateDraftSchema,
  activateAgreementSchema,
  updateMetadataTagsSchema,
  queryAgreementsSchema,
} from '../validators/agreement-validators.js';
import { saveDocumentFieldsSchema } from '../validators/field-validators.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../utils/errors.js';
import { requirePermission } from '../middleware/rbac-middleware.js';
import { enforceTenantActiveStatus } from '../middleware/tenant-status-middleware.js';
import { createRateLimiter } from '../middleware/rate-limiter.js';
import { isSuperAdmin } from '../config/roles.js';
import {
  PdfAssemblyService,
  type AssemblePdfField,
  type AssemblePdfRecipient,
} from '../services/pdf-assembly-service.js';
import { KeyCustodyService } from '../services/key-custody-service.js';
import { TsaService } from '../services/tsa-service.js';
import { PadesSealingService } from '../services/pades-sealing-service.js';
import { SigningClient } from '../services/signing-client.js';
import type { Env } from '../index.js';

export interface AgreementDeps {
  prisma?: PrismaClient;
  audit?: AuditService;
  agreementService?: AgreementService;
}

function formatDocumentFieldsValidationError(error: {
  issues: Array<{ path: PropertyKey[]; message?: string }>;
}): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid document fields payload';

  const path = issue.path;
  if (path[0] === 'recipients' && typeof path[1] === 'number') {
    const recipientIndex = path[1] + 1;
    const prop = path[2];
    if (prop === 'color') {
      return `Recipient ${recipientIndex} has an invalid color.`;
    }
    if (prop === 'name') {
      return `Recipient ${recipientIndex} has an invalid name.`;
    }
    if (prop === 'email') {
      return `Recipient ${recipientIndex} has an invalid email.`;
    }
    if (prop === 'role') {
      return `Recipient ${recipientIndex} has an invalid role.`;
    }
    return `Recipient ${recipientIndex} has an invalid ${String(prop || 'field')}.`;
  }

  if (path[0] === 'fields' && typeof path[1] === 'number') {
    const fieldIndex = path[1] + 1;
    const prop = path[2];
    if (prop === 'recipientId') {
      return `Field ${fieldIndex} must be assigned to a recipient.`;
    }
    if (prop === 'type') {
      return `Field ${fieldIndex} has an invalid type.`;
    }
    return `Field ${fieldIndex} has an invalid ${String(prop || 'property')}.`;
  }

  return issue.message || 'Invalid document fields payload';
}

export function createAgreementRoutes(deps?: AgreementDeps) {
  const agreements = new Hono<{ Bindings: Env }>();

  agreements.use('/*', createRateLimiter(100, 60_000));

  function getServices(c: any) {
    if (deps?.agreementService && !deps?.prisma) {
      return { service: deps.agreementService, prisma: undefined, audit: deps?.audit };
    }

    const prisma = getDbClient(c, deps?.prisma);
    const audit = deps?.audit || new PrismaAuditService(prisma);
    const service = deps?.agreementService || new AgreementService(prisma, audit);
    return { service, prisma, audit };
  }

  // GET /api/v1/agreements (List & Search - INK-248 scoped for privacy)
  agreements.get(
    '/',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:read'),
    async (c) => {
      const { service } = getServices(c);
      const userPayload = c.get('userPayload') as any;
      const orgId = userPayload?.orgId || 'default-org-id';
      const userId = userPayload?.sub || 'unknown';
      const userRole = userPayload?.role || 'user';
      const userEmail = userPayload?.email;

      const queryParams = {
        page: c.req.query('page'),
        limit: c.req.query('limit'),
        status: c.req.query('status'),
        isArchived: c.req.query('isArchived'),
        tag: c.req.query('tag'),
        search: c.req.query('search'),
      };

      const parsed = queryAgreementsSchema.safeParse(queryParams);
      if (!parsed.success) {
        throw new BadRequestError(parsed.error.issues[0]?.message || 'Invalid query parameters');
      }

      const result = await service.listAgreements(orgId, parsed.data, userId, userRole, userEmail);
      return c.json(result, 200);
    },
  );

  // POST /api/v1/agreements/upload (INK-66 Upload PDF/DOCX/MD)
  agreements.post(
    '/upload',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:create'),
    async (c) => {
      const { service } = getServices(c);
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';

      const body = await c.req.json().catch(() => null);
      const parsed = createUploadAgreementSchema.safeParse(body);

      if (!parsed.success) {
        throw new BadRequestError(parsed.error.issues[0]?.message || 'Invalid upload payload');
      }

      const agreement = await service.uploadAgreementFile(orgId, authorId, parsed.data);
      return c.json(agreement, 201);
    },
  );

  // POST /api/v1/agreements/scratch (INK-67 Create from scratch Markdown)
  agreements.post(
    '/scratch',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:create'),
    async (c) => {
      const { service } = getServices(c);
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';

      const body = await c.req.json().catch(() => null);
      const parsed = createScratchAgreementSchema.safeParse(body);

      if (!parsed.success) {
        throw new BadRequestError(
          parsed.error.issues[0]?.message || 'Invalid scratch creation payload',
        );
      }

      const agreement = await service.createFromScratch(orgId, authorId, parsed.data);
      return c.json(agreement, 201);
    },
  );

  // GET /api/v1/agreements/:id (Get single agreement details)
  agreements.get(
    '/:id',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:read'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const orgId = userPayload?.orgId || 'default-org-id';
      const userId = userPayload?.sub || 'unknown';
      const userRole = userPayload?.role || 'user';

      const agreement = await service.getAgreementById(
        orgId,
        agreementId,
        userId,
        userRole,
        userPayload?.email,
      );
      return c.json(agreement, 200);
    },
  );

  // PATCH /api/v1/agreements/:id/draft (INK-68 Save draft & autosave, bump minor version)
  agreements.patch(
    '/:id/draft',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:update'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const body = await c.req.json().catch(() => null);
      const parsed = updateDraftSchema.safeParse(body);

      if (!parsed.success) {
        throw new BadRequestError(
          parsed.error.issues[0]?.message || 'Invalid draft update payload',
        );
      }

      const updated = await service.saveDraft(orgId, authorId, agreementId, parsed.data, userRole);
      return c.json(updated, 200);
    },
  );

  // POST /api/v1/agreements/:id/activate (Move draft to ACTIVE and bump to major version)
  agreements.post(
    '/:id/activate',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:update'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
      const parsed = activateAgreementSchema.safeParse(body);

      if (!parsed.success) {
        throw new BadRequestError(parsed.error.issues[0]?.message || 'Invalid activation payload');
      }

      const activated = await service.activateAgreement(
        orgId,
        authorId,
        agreementId,
        parsed.data,
        userRole,
      );
      return c.json(activated, 200);
    },
  );

  // GET /api/v1/agreements/:id/history (Get concise audit history timeline)
  agreements.get(
    '/:id/history',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:read'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const orgId = userPayload?.orgId || 'default-org-id';
      const userId = userPayload?.sub || 'unknown';
      const userRole = userPayload?.role || 'user';

      const history = await service.getAgreementHistory(
        orgId,
        agreementId,
        userId,
        userRole,
        userPayload?.email,
      );
      return c.json(history, 200);
    },
  );

  // POST /api/v1/agreements/:id/sign-session (In-app authenticated signing session - INK-278)
  agreements.post(
    '/:id/sign-session',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:read'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const orgId = userPayload?.orgId || 'default-org-id';
      const userEmail = userPayload?.email;
      const userId = userPayload?.sub;
      const userRole = userPayload?.role;

      if (!userEmail) {
        throw new BadRequestError('User email is required to initiate signing session.');
      }

      const session = await service.createSignerSession(
        orgId,
        agreementId,
        userEmail,
        userId,
        userRole,
      );
      return c.json({ success: true, data: session }, 200);
    },
  );

  // GET /api/v1/agreements/:id/file (Stream original PDF / Markdown binary - INK-248 restricted for Super Admin)
  agreements.get(
    '/:id/file',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:read'),
    async (c) => {
      const { service, prisma, audit } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const userEmail = userPayload?.email;
      const userRole = userPayload?.role || 'user';
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';

      const agreement = await service.getAgreementById(
        orgId,
        agreementId,
        authorId,
        userRole,
        userEmail,
      );

      // INK-248 / INK-305: Super Admin is restricted to metadata only for other users' files,
      // but is permitted to access and view their own authored documents.
      if (
        (isSuperAdmin(userEmail) || userRole === 'super_admin') &&
        agreement.authorId !== authorId
      ) {
        throw new ForbiddenError(
          'Super Admins are restricted to metadata only and cannot access private file contents of other users.',
        );
      }
      const meta = (agreement.metadata as Record<string, unknown>) || {};
      let fileData =
        (meta.signedPdfBase64 as string | undefined) ||
        (meta.sealedPdfBase64 as string | undefined);

      if (agreement.status === 'COMPLETED' && !fileData) {
        // Self-heal: Agreement completed but sealed PDF was not saved. Attempt sealing now!
        if (prisma) {
          try {
            const keyCustody = new KeyCustodyService();
            const tsa = new TsaService({
              primaryUrl: c.env?.TSA_PRIMARY_URL || process.env.TSA_PRIMARY_URL,
              fallbackUrl: c.env?.TSA_FALLBACK_URL || process.env.TSA_FALLBACK_URL,
              fallback2Url: c.env?.TSA_FALLBACK2_URL || process.env.TSA_FALLBACK2_URL,
              beatQuantumCnsaUrl: c.env?.BEATQUANTUM_TSA_URL || process.env.BEATQUANTUM_TSA_URL,
            });
            const sealingService = new PadesSealingService(
              prisma,
              keyCustody,
              tsa,
              audit,
              new SigningClient(c.env?.SIGNING_SERVICE_URL, c.env?.SIGNING_SERVICE_TOKEN),
              c.env?.KEY_CUSTODY_MASTER_KEY || c.env?.JWT_SECRET,
            );
            const sealResult = await sealingService.sealAgreement({
              agreementId: agreement.id,
              organisationId: agreement.organisationId,
            });
            if (sealResult.status === 'SUCCESS' && sealResult.sealedPdfBase64) {
              fileData = sealResult.sealedPdfBase64;
            }
          } catch (sealErr) {
            console.warn('[AGREEMENTS_FILE] Self-healing seal attempt failed:', sealErr);
          }
        }

        if (!fileData) {
          throw new NotFoundError(
            'The original signed document is unavailable. Retry final sealing instead of regenerating it.',
          );
        }
      }

      if (!fileData && agreement.status !== 'COMPLETED') {
        fileData = (meta.fileBase64 as string | undefined) || (meta.fileData as string | undefined);
      }

      const formatQuery = c.req.query('format')?.toLowerCase();
      const isPdfRequested =
        formatQuery === 'pdf' ||
        (!formatQuery &&
          (agreement.mimeType === 'application/pdf' ||
            agreement.fileName?.toLowerCase().endsWith('.pdf') ||
            !agreement.fileName));

      if (fileData) {
        const base64Content = fileData.includes(',') ? fileData.split(',')[1] : fileData;
        const binaryBuffer = Buffer.from(base64Content || '', 'base64');
        const pdfFileName = (agreement.fileName || `${agreement.title}.pdf`).replace(
          /\.md$/i,
          '.pdf',
        );
        return c.body(binaryBuffer, 200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="${pdfFileName}"`,
        });
      }

      if (agreement.markdownContent && agreement.status !== 'COMPLETED') {
        if (isPdfRequested) {
          const pdfAssembly = new PdfAssemblyService();
          const rawFields = agreement.fields as Record<string, unknown> | null;
          const agreementFields = (Array.isArray(rawFields?.fields)
            ? rawFields.fields
            : Array.isArray(agreement.fields)
              ? agreement.fields
              : []) as unknown as AssemblePdfField[];
          const agreementRecipients = (Array.isArray((agreement as any).recipients)
            ? (agreement as any).recipients
            : Array.isArray(rawFields?.recipients)
              ? rawFields.recipients
              : []) as unknown as AssemblePdfRecipient[];
          const pdfBytes = await pdfAssembly.assembleDocument({
            agreementTitle: agreement.title,
            envelopeId: `ENV-${agreement.id.replace(/-/g, '').toUpperCase()}`,
            markdownContent: agreement.markdownContent,
            fields: agreementFields,
            recipients: agreementRecipients,
            includeCertificate: false,
          });
          const pdfFileName = (agreement.fileName || `${agreement.title}.pdf`).replace(
            /\.md$/i,
            '.pdf',
          );
          return c.body(Buffer.from(pdfBytes), 200, {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `inline; filename="${pdfFileName}"`,
          });
        }

        return c.text(agreement.markdownContent, 200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `inline; filename="${agreement.fileName || 'agreement.md'}"`,
        });
      }

      throw new NotFoundError('Agreement file is unavailable.');
    },
  );

  // POST /api/v1/agreements/:id/versions (INK-69 Create version)
  agreements.post(
    '/:id/versions',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:update'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
      const version = await service.createVersion(
        orgId,
        authorId,
        agreementId,
        body?.changeSummary,
        userRole,
      );
      return c.json(version, 201);
    },
  );

  // GET /api/v1/agreements/:id/versions (INK-69 List versions)
  agreements.get(
    '/:id/versions',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:read'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const orgId = userPayload?.orgId || 'default-org-id';
      const userId = userPayload?.sub || 'unknown';
      const userRole = userPayload?.role || 'user';

      const versions = await service.listVersions(orgId, agreementId, userId, userRole);
      return c.json(versions, 200);
    },
  );

  // POST /api/v1/agreements/:id/clone (INK-70 Clone agreement)
  agreements.post(
    '/:id/clone',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:create'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const cloned = await service.cloneAgreement(orgId, authorId, agreementId, userRole);
      return c.json(cloned, 201);
    },
  );

  // POST /api/v1/agreements/:id/archive & unarchive (INK-71)
  agreements.post(
    '/:id/archive',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:update'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const archived = await service.setArchiveStatus(orgId, authorId, agreementId, true, userRole);
      return c.json(archived, 200);
    },
  );

  agreements.post(
    '/:id/unarchive',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:update'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const unarchived = await service.setArchiveStatus(
        orgId,
        authorId,
        agreementId,
        false,
        userRole,
      );
      return c.json(unarchived, 200);
    },
  );

  // DELETE /api/v1/agreements/:id (INK-271 Delete agreement record)
  agreements.delete(
    '/:id',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:delete'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const deleted = await service.deleteAgreement(orgId, authorId, agreementId, userRole);
      return c.json(deleted, 200);
    },
  );

  // PATCH /api/v1/agreements/:id/metadata (INK-72 Metadata & tags)
  agreements.patch(
    '/:id/metadata',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:update'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const body = await c.req.json().catch(() => null);
      const parsed = updateMetadataTagsSchema.safeParse(body);

      if (!parsed.success) {
        throw new BadRequestError(parsed.error.issues[0]?.message || 'Invalid metadata payload');
      }

      const updated = await service.updateMetadataAndTags(
        orgId,
        authorId,
        agreementId,
        parsed.data,
        userRole,
      );
      return c.json(updated, 200);
    },
  );

  // GET /api/v1/agreements/:id/fields (Get document fields & recipients - INK-78 to INK-85)
  agreements.get(
    '/:id/fields',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:read'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const orgId = userPayload?.orgId || 'default-org-id';
      const userId = userPayload?.sub || 'unknown';
      const userRole = userPayload?.role || 'user';

      const result = await service.getAgreementFields(orgId, agreementId, userId, userRole);
      return c.json(result, 200);
    },
  );

  // PUT /api/v1/agreements/:id/fields (Save document fields & recipients - INK-78 to INK-85)
  agreements.put(
    '/:id/fields',
    jwtAuth(),
    enforceTenantActiveStatus(),
    requirePermission('documents:update'),
    async (c) => {
      const { service } = getServices(c);
      const agreementId = c.req.param('id');
      const userPayload = c.get('userPayload') as any;
      const authorId = userPayload?.sub || 'unknown';
      const orgId = userPayload?.orgId || 'default-org-id';
      const userRole = userPayload?.role || 'user';

      const body = await c.req.json().catch(() => null);
      const parsed = saveDocumentFieldsSchema.safeParse(body);

      if (!parsed.success) {
        throw new BadRequestError(formatDocumentFieldsValidationError(parsed.error));
      }

      const result = await service.saveAgreementFields(
        orgId,
        authorId,
        agreementId,
        parsed.data,
        userRole,
      );
      return c.json(result, 200);
    },
  );

  return agreements;
}
