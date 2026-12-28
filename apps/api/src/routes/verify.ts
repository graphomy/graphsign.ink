import { SigningClient } from '../services/signing-client.js';
import { Hono } from 'hono';
import type { PrismaClient } from '@graphsign/db';
import { getDbClient } from '../utils/db.js';
import { VerificationService } from '../services/verification-service.js';
import { BatchVerificationService } from '../services/batch-verification-service.js';
import { CrlOcspService } from '../services/crl-ocsp-service.js';
import { KeyCustodyService } from '../services/key-custody-service.js';
import { TsaService } from '../services/tsa-service.js';
import { PrismaAuditService, type AuditService } from '../services/audit-service.js';
import { verifyHashSchema } from '../validators/certificate-validators.js';
import { BadRequestError } from '../utils/errors.js';
import type { Env } from '../index.js';
import { createAuditCertificatePdf } from '../services/audit-certificate-pdf.js';

export interface VerifyDeps {
  prisma?: PrismaClient;
  verificationService?: VerificationService;
  batchService?: BatchVerificationService;
  keyCustodyService?: KeyCustodyService;
  crlOcspService?: CrlOcspService;
  auditService?: AuditService;
}

export function createPublicVerifyRoutes(deps?: VerifyDeps) {
  const verify = new Hono<{ Bindings: Env }>();

  function getServices(c: any) {
    const prisma = getDbClient(c, deps?.prisma);

    const keyCustody = deps?.keyCustodyService || new KeyCustodyService();
    const crlOcsp = deps?.crlOcspService || new CrlOcspService(prisma);
    const audit = deps?.auditService || new PrismaAuditService(prisma);

    const tsaService = new TsaService({
      primaryUrl: c.env?.TSA_PRIMARY_URL || process.env.TSA_PRIMARY_URL,
      fallbackUrl: c.env?.TSA_FALLBACK_URL || process.env.TSA_FALLBACK_URL,
      fallback2Url: c.env?.TSA_FALLBACK2_URL || process.env.TSA_FALLBACK2_URL,
      beatQuantumCnsaUrl: c.env?.BEATQUANTUM_TSA_URL || process.env.BEATQUANTUM_TSA_URL,
    });
    const verificationService =
      deps?.verificationService ||
      new VerificationService(
        prisma,
        keyCustody,
        crlOcsp,
        audit,
        new SigningClient(c.env?.SIGNING_SERVICE_URL, c.env?.SIGNING_SERVICE_TOKEN),
        tsaService,
        c.env?.KEY_CUSTODY_MASTER_KEY || c.env?.JWT_SECRET,
      );
    const batchService =
      deps?.batchService || new BatchVerificationService(verificationService, audit);

    const context = {
      ipAddress: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || undefined,
      userAgent: c.req.header('user-agent') || undefined,
    };

    return { verificationService, batchService, context };
  }

  // GET /verify/:token (Public lookup by token from QR or URL)
  verify.get('/:token', async (c) => {
    const { verificationService, context } = getServices(c);
    const token = c.req.param('token');
    const report = await verificationService.verifyByToken(token, context);
    return c.json(report, 200);
  });

  // POST /verify/hash (Public lookup by client-computed hash)
  verify.post('/hash', async (c) => {
    const { verificationService, context } = getServices(c);
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);
    const parseResult = verifyHashSchema.safeParse(body);

    if (!parseResult.success) {
      return c.json(
        {
          valid: false,
          error: 'Invalid payload: ' + parseResult.error.issues.map((e) => e.message).join(', '),
        },
        400,
      );
    }
    const report = await verificationService.verifyByHash(parseResult.data.hash, context);
    return c.json(report, 200);
  });

  // POST /verify/file (Public lookup by file payload - INK-135)
  verify.post('/file', async (c) => {
    const { verificationService, context } = getServices(c);
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);

    if (!body.fileData) {
      throw new BadRequestError('Missing fileData in request payload.');
    }

    const report = await verificationService.verifyUploadedFile(body.fileData, {
      expectedToken: body.expectedToken,
      suppliedPublicKeyPem: body.publicKeyPem || body.certificatePem,
      context,
    });
    return c.json(report, 200);
  });

  // POST /verify/offline (Offline verification without DB/network - INK-137)
  verify.post('/offline', async (c) => {
    const { verificationService } = getServices(c);
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);

    if (!body.fileData) {
      throw new BadRequestError('Missing fileData in request payload.');
    }

    const report = await verificationService.verifyOffline(
      body.fileData,
      body.publicKeyPem || body.certificatePem,
    );
    return c.json(report, 200);
  });

  // POST /verify/batch (Batch verify up to 100 documents - INK-136)
  verify.post('/batch', async (c) => {
    const { batchService, context } = getServices(c);
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);

    if (!body.items || !Array.isArray(body.items)) {
      throw new BadRequestError('Error: No documents selected.');
    }

    const result = await batchService.processBatch(body.items, { context });
    return c.json(result, 200);
  });

  // POST /verify/batch/export (Download batch verification report CSV/PDF - INK-136)
  verify.post('/batch/export', async (c) => {
    const { batchService, context } = getServices(c);
    const body = await c.req.json<Record<string, any>>().catch(() => ({}) as Record<string, any>);

    if (!body.items || !Array.isArray(body.items)) {
      throw new BadRequestError('Error: No documents selected.');
    }

    const format = body.format === 'pdf' ? 'pdf' : 'csv';
    const batchResult = await batchService.processBatch(body.items, { context });

    if (format === 'pdf') {
      const pdfBytes = await batchService.generatePdfReport(batchResult);
      return new Response(pdfBytes, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="batch-verification-report.pdf"',
        },
      });
    }

    const csv = batchService.generateCsvReport(batchResult);
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="batch-verification-report.csv"',
      },
    });
  });

  // GET /verify/:token/certificate (Public download certificate of authenticity)
  verify.get('/:token/certificate', async (c) => {
    const { verificationService } = getServices(c);
    const token = c.req.param('token');
    if (c.req.query('format') === 'pdf') {
      const report = await verificationService.verifyByToken(token);
      const bytes = await createAuditCertificatePdf(report);
      return c.body(new Uint8Array(bytes), 200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="graphsign-audit-certificate.pdf"',
        'Cache-Control': 'no-store',
      });
    }
    const cert = await verificationService.generateVerificationCertificate(token);
    return c.json(cert, 200);
  });

  return verify;
}
