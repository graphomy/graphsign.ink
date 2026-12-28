import { describe, it, expect, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { decryptPrivateKey, encryptPrivateKey, resolveMasterKey } from './key-encryption.js';
import { CertificateService } from '../services/certificate-service.js';
import { KeyCustodyService } from '../services/key-custody-service.js';
import { PdfSignerEngine } from '../services/pdf-signer-engine.js';
import { VerificationService } from '../services/verification-service.js';
import { createCertificateRoutes } from '../routes/certificates.js';
import { signJwt } from '../utils/jwt.js';
import { errorHandler } from '../middleware/error-handler.js';
import { Hono } from 'hono';

describe('PQC Security Tests (Private Key Custody, Access Control, Substitution & Tampering)', () => {
  const keyCustody = new KeyCustodyService();
  const masterKey = 'super-secure-32-byte-master-key-for-tests-1234';

  it('never stores plaintext private keys and enforces tenant-bound AES-256-GCM decryption', async () => {
    const kp = await keyCustody.generateKeyPair('ML_DSA_65');
    const encrypted = await encryptPrivateKey(
      kp.privateKeyPem,
      { organisationId: 'org-A', keyId: kp.keyId, algorithm: 'ML_DSA_65', keyVersion: 1 },
      masterKey,
    );

    expect(encrypted).not.toContain('BEGIN PRIVATE KEY');
    expect(encrypted).toContain('AES-256-GCM');

    // Valid tenant context decrypts cleanly
    const decrypted = await decryptPrivateKey(
      encrypted,
      { organisationId: 'org-A', keyId: kp.keyId, algorithm: 'ML_DSA_65', keyVersion: 1 },
      masterKey,
    );
    expect(decrypted).toBe(kp.privateKeyPem);

    // Cross-tenant or keyId/version substitution fails AES-GCM AAD tag check
    await expect(
      decryptPrivateKey(
        encrypted,
        { organisationId: 'org-B', keyId: kp.keyId, algorithm: 'ML_DSA_65', keyVersion: 1 },
        masterKey,
      ),
    ).rejects.toThrow();

    await expect(
      decryptPrivateKey(
        encrypted,
        { organisationId: 'org-A', keyId: kp.keyId, algorithm: 'ML_DSA_65', keyVersion: 2 },
        masterKey,
      ),
    ).rejects.toThrow();
  });

  it('fails closed in production when KEY_CUSTODY_MASTER_KEY is missing', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevKey = process.env.KEY_CUSTODY_MASTER_KEY;
    const prevJwt = process.env.JWT_SECRET;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.KEY_CUSTODY_MASTER_KEY;
      delete process.env.JWT_SECRET;
      expect(() => resolveMasterKey()).toThrow(/KEY_CUSTODY_MASTER_KEY/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevKey !== undefined) process.env.KEY_CUSTODY_MASTER_KEY = prevKey;
      if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
    }
  });

  it('never exposes private keys or encryptedPrivateKey in Certificate API responses and enforces RBAC', async () => {
    const storedCerts: any[] = [];
    const mockPrisma: any = {
      organisation: { findUnique: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Sec Org' }) },
      signingCertificate: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockImplementation(async () => storedCerts),
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          storedCerts.push(data);
          return data;
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const mockAudit: any = { log: vi.fn().mockResolvedValue({}) };
    const certService = new CertificateService(
      mockPrisma,
      keyCustody,
      mockAudit,
      { configured: false } as any,
      masterKey,
    );

    const created = await certService.generateSelfSigned('org-1', 'usr-1', {
      name: 'PQC Secret Protection Cert',
      algorithm: 'ML_DSA_65',
    });

    // DB record has encryptedPrivateKey, but returned API object strips it
    expect(storedCerts[0].encryptedPrivateKey).toBeTruthy();
    expect((created.certificate as any).encryptedPrivateKey).toBeUndefined();
    expect((created.certificate as any).privateKeyPem).toBeUndefined();

    const app = new Hono();
    app.onError(errorHandler);
    app.route('/certs', createCertificateRoutes({ prisma: mockPrisma, audit: mockAudit }));

    const viewerToken = await signJwt({
      sub: 'usr-viewer',
      email: 'v@org.com',
      orgId: 'org-1',
      role: 'signer',
    });
    const forbiddenRes = await app.request('/certs/generate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Unauthorized', algorithm: 'ML_DSA_65' }),
    });
    expect(forbiddenRes.status).toBe(403);

    const adminToken = await signJwt({
      sub: 'usr-admin',
      email: 'a@org.com',
      orgId: 'org-1',
      role: 'org_admin',
    });
    const listRes = await app.request('/certs', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as any[];
    expect(listBody[0].encryptedPrivateKey).toBeUndefined();
    expect(listBody[0].privateKeyPem).toBeUndefined();
  });

  it('rejects key substitution, signature tampering, and document replay attacks', async () => {
    const docA = await PDFDocument.create();
    docA.addPage([595, 842]).drawText('Original Document A - Pay $100', { x: 50, y: 700 });
    const bytesA = await docA.save();

    const docB = await PDFDocument.create();
    docB.addPage([595, 842]).drawText('Substituted Document B - Pay $999999', { x: 50, y: 700 });
    const bytesB = await docB.save();

    const kpSigner = await keyCustody.generateKeyPair('ML_DSA_65');
    const kpAttacker = await keyCustody.generateKeyPair('ML_DSA_65');

    const signedA = await PdfSignerEngine.signPdf({
      pdfBytes: bytesA,
      certificatePem: '',
      privateKeyPem: kpSigner.privateKeyPem,
      algorithm: 'ML_DSA_65',
    });

    const verifier = new VerificationService({} as any, keyCustody, undefined, undefined, {
      configured: false,
    } as any);

    // 1. Key substitution: verifying signed PDF against attacker's public key fails
    const keySubReport = await verifier.verifyOffline(
      signedA.signedPdfBytes,
      kpAttacker.publicKeyPem,
    );
    expect(keySubReport.isValid).toBe(false);
    expect(keySubReport.status).toBe('TAMPERED');

    // 2. Signature tampering: flipping a byte in /Contents hex CMS signature fails
    const tamperedSigPdf = Buffer.from(signedA.signedPdfBytes);
    const contentsMatch = tamperedSigPdf.toString('latin1').match(/\/Contents\s*<([0-9a-fA-F]+)>/);
    const sigPos = contentsMatch!.index! + '/Contents <'.length + signedA.hexSignatureLength - 200;
    tamperedSigPdf[sigPos] = tamperedSigPdf[sigPos] === 0x30 ? 0x31 : 0x30;
    const sigTamperReport = await verifier.verifyOffline(tamperedSigPdf);
    expect(sigTamperReport.isValid).toBe(false);
    expect(sigTamperReport.status).toBe('TAMPERED');

    // 3. Replay / document substitution: copying /Contents from Doc A into Doc B fails ByteRange digest
    const signedB = await PdfSignerEngine.signPdf({
      pdfBytes: bytesB,
      certificatePem: '',
      privateKeyPem: kpAttacker.privateKeyPem,
      algorithm: 'ML_DSA_65',
    });
    const contentsB = Buffer.from(signedB.signedPdfBytes)
      .toString('latin1')
      .match(/\/Contents\s*<([0-9a-fA-F]+)>/);
    const replayedPdf = Buffer.from(signedB.signedPdfBytes);
    const hexStartB = contentsB!.index! + '/Contents <'.length;
    replayedPdf.write(contentsMatch![1]!.slice(0, contentsB![1]!.length), hexStartB, 'latin1');
    const replayReport = await verifier.verifyOffline(replayedPdf);
    expect(replayReport.isValid).toBe(false);
    expect(replayReport.status).toBe('TAMPERED');
  });
});
