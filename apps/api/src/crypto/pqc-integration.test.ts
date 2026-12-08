import { describe, it, expect, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { PdfSignerEngine } from '../services/pdf-signer-engine.js';
import { PadesSealingService } from '../services/pades-sealing-service.js';
import { VerificationService } from '../services/verification-service.js';
import { CertificateService } from '../services/certificate-service.js';
import { KeyCustodyService } from '../services/key-custody-service.js';
import { TsaService } from '../services/tsa-service.js';
import {
  buildCmsSignedAttributes,
  buildCmsSignedData,
  buildX509TbsCertificate,
  derInteger,
  derOctetString,
  derSequence,
  derToPem,
  derX509Time,
  finalizeX509Certificate,
  oidToDer,
  parseDer,
  parseX509CertificateDer,
  pemToDer,
} from './asn1.js';
import { CMS_OIDS, HASH_OIDS } from './oids.js';

/** Builds a real RFC 3161 TimeStampResp signed with ML-DSA-87 for deterministic TSA verification tests. */
async function buildSignedMlDsa87TimeStampResp(
  imprintDigestBytes: Uint8Array,
  tsaTime = new Date('2026-12-08T00:00:00Z'),
) {
  const keyCustody = new KeyCustodyService();
  const rootKp = await keyCustody.generateKeyPair('SLH_DSA_SHA2_128F');
  const tsuKp = await keyCustody.generateKeyPair('ML_DSA_87');

  const rootFrom = new Date('2026-01-01T00:00:00Z');
  const rootTo = new Date('2046-01-01T00:00:00Z');
  const rootTbs = buildX509TbsCertificate({
    serialNumberBytes: new Uint8Array([0x01]),
    signatureAlgorithm: 'SLH_DSA_SHA2_128F',
    subject: { commonName: 'BeatQuantum TSA Root R3', organization: 'BeatQuantum Limited' },
    validFrom: rootFrom,
    validTo: rootTo,
    spkiDer: pemToDer(rootKp.publicKeyPem),
    isCa: true,
  });
  const rootSig = await keyCustody.signBytes('SLH_DSA_SHA2_128F', rootKp.privateKeyPem, rootTbs);
  const rootCertDer = finalizeX509Certificate(rootTbs, 'SLH_DSA_SHA2_128F', rootSig);

  const tsuTbs = buildX509TbsCertificate({
    serialNumberBytes: new Uint8Array([0x02]),
    signatureAlgorithm: 'SLH_DSA_SHA2_128F',
    subject: { commonName: 'BeatQuantum CNSA TSU', organization: 'BeatQuantum Limited' },
    issuer: { commonName: 'BeatQuantum TSA Root R3', organization: 'BeatQuantum Limited' },
    validFrom: rootFrom,
    validTo: rootTo,
    spkiDer: pemToDer(tsuKp.publicKeyPem),
    isCa: false,
  });
  const tsuCertSig = await keyCustody.signBytes('SLH_DSA_SHA2_128F', rootKp.privateKeyPem, tsuTbs);
  const tsuCertDer = finalizeX509Certificate(tsuTbs, 'SLH_DSA_SHA2_128F', tsuCertSig);

  const tstInfo = derSequence(
    derInteger(1),
    oidToDer('1.3.6.1.4.1.66626.1.1'),
    derSequence(derSequence(oidToDer(HASH_OIDS['SHA-256'])), derOctetString(imprintDigestBytes)),
    derInteger(42),
    derX509Time(tsaTime),
  );
  const tstDigest = new Uint8Array(await crypto.subtle.digest('SHA-512', new Uint8Array(tstInfo)));
  const certSha = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(tsuCertDer)));
  const { signedAttrsImplicitDer, signedAttrsSetDer } = buildCmsSignedAttributes({
    messageDigest: tstDigest,
    signingTime: tsaTime,
    certSha256: certSha,
  });
  const tsuSig = await keyCustody.signBytes('ML_DSA_87', tsuKp.privateKeyPem, signedAttrsSetDer);
  // Build proper TimeStampResp with TSTInfo encapsulated
  const resp = buildTimeStampRespWithEncapTstInfo(
    tsuCertDer,
    rootCertDer,
    tstInfo,
    signedAttrsImplicitDer,
    tsuSig,
  );
  return {
    respDer: resp,
    trustedChainPem: `${derToPem(tsuCertDer, 'CERTIFICATE')}\n${derToPem(rootCertDer, 'CERTIFICATE')}`,
  };
}

function buildTimeStampRespWithEncapTstInfo(
  tsuCertDer: Uint8Array,
  rootCertDer: Uint8Array,
  tstInfo: Uint8Array,
  signedAttrsImplicitDer: Uint8Array,
  tsuSig: Uint8Array,
): Uint8Array {
  const cms = buildCmsSignedData({
    digestAlgorithm: 'SHA-512',
    signatureAlgorithm: 'ML_DSA_87',
    signerCertDer: tsuCertDer,
    extraCertsDer: [rootCertDer],
    signedAttrsImplicitDer,
    signatureBytes: tsuSig,
  });
  // Use minimal SignedData wrapper carrying eContent for parseTimeStampResp
  const pkiStatus = derSequence(derInteger(0));
  // Build SignedData directly with TSTInfo inside encapContentInfo [0]
  const parsedRoot = derToPem(tsuCertDer, 'CERTIFICATE');
  void parsedRoot;
  void cms;

  // Reconstruct SignedData with encapContentInfo carrying tstInfo
  const digestAlgId = derSequence(oidToDer(HASH_OIDS['SHA-512']));
  const encapContentInfo = derSequence(
    oidToDer(CMS_OIDS.TST_INFO),
    new Uint8Array([
      0xa0,
      ...encodeLen(derOctetString(tstInfo).length),
      ...derOctetString(tstInfo),
    ]),
  );
  const certs = new Uint8Array([
    0xa0,
    ...encodeLen(tsuCertDer.length + rootCertDer.length),
    ...tsuCertDer,
    ...rootCertDer,
  ]);
  const signerInfo = buildTsaSignerInfo(tsuCertDer, digestAlgId, signedAttrsImplicitDer, tsuSig);
  const signedData = derSequence(
    derInteger(3),
    derSequenceWithSetTag(digestAlgId),
    encapContentInfo,
    certs,
    derSequenceWithSetTag(signerInfo),
  );
  const contentInfo = derSequence(
    oidToDer(CMS_OIDS.SIGNED_DATA),
    new Uint8Array([0xa0, ...encodeLen(signedData.length), ...signedData]),
  );
  return derSequence(pkiStatus, contentInfo);
}

function encodeLen(len: number): number[] {
  if (len < 128) return [len];
  if (len < 256) return [0x81, len];
  return [0x82, (len >> 8) & 0xff, len & 0xff];
}

function derSequenceWithSetTag(item: Uint8Array): Uint8Array {
  return new Uint8Array([0x31, ...encodeLen(item.length), ...item]);
}

function buildTsaSignerInfo(
  certDer: Uint8Array,
  digestAlgId: Uint8Array,
  signedAttrsImplicitDer: Uint8Array,
  sig: Uint8Array,
): Uint8Array {
  const parsed = parseX509CertificateDer(certDer);
  const tbs = parseDer(parsed.tbsRaw);
  const serialNode = tbs.children[1]!;
  const issuerNode = tbs.children[3]!;
  const sid = derSequence(issuerNode.raw, serialNode.raw);
  const sigAlgId = derSequence(oidToDer('2.16.840.1.101.3.4.3.19'));
  return derSequence(
    derInteger(1),
    sid,
    digestAlgId,
    signedAttrsImplicitDer,
    sigAlgId,
    derOctetString(sig),
  );
}

describe('PQC End-to-End Integration Tests (PDF Signing, Verification, TSA, DB, Legacy RSA)', () => {
  const keyCustody = new KeyCustodyService();

  it('signs PDF with ML-DSA-65 + BeatQuantum ML-DSA-87 TSA and verifies independently offline', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]).drawText('Post-Quantum Executed Agreement', { x: 50, y: 720 });
    const basePdf = await doc.save();

    const signerKp = await keyCustody.generateKeyPair('ML_DSA_65');
    let trustedChain = '';
    const tsaService = new TsaService({ allowMockTimestamp: false }, undefined, keyCustody);

    const signed = await PdfSignerEngine.signPdf({
      pdfBytes: basePdf,
      certificatePem: '',
      privateKeyPem: signerKp.privateKeyPem,
      algorithm: 'ML_DSA_65',
      reason: 'PQC ML-DSA-65 Integration Test',
      requestTimestamp: async (sigBytes) => {
        const sigSha256 = new Uint8Array(
          await crypto.subtle.digest('SHA-256', new Uint8Array(sigBytes)),
        );
        const built = await buildSignedMlDsa87TimeStampResp(sigSha256);
        trustedChain = built.trustedChainPem;
        return built.respDer;
      },
    });

    expect(signed.algorithm).toBe('ML_DSA_65');
    expect(signed.hashAlgorithm).toBe('SHA-512');
    expect(signed.signatureValueBytes.length).toBe(3309);

    const verificationService = new VerificationService(
      {} as any,
      keyCustody,
      undefined,
      undefined,
      { configured: false } as any,
      tsaService,
    );

    const report = await verificationService.verifyOffline(signed.signedPdfBytes);
    expect(report.isValid).toBe(true);
    expect(report.status).toBe('VALID');
    expect(report.sealDetails.algorithm).toBe('ML_DSA_65');
    expect(report.sealDetails.quantumResistant).toBe(true);
    expect(report.cryptographicVerification?.valid).toBe(true);
    expect(report.cryptographicVerification?.classification).toBe('POST_QUANTUM');
    expect(report.timestampEvidence?.present).toBe(true);
    expect(report.timestampEvidence?.verified).toBe(true);
    expect(report.timestampEvidence?.algorithm).toBe('ML_DSA_87');
    expect(report.timestampEvidence?.quantumResistant).toBe(true);
    expect(trustedChain).toContain('BEGIN CERTIFICATE');

    // Tampered timestamp token must fail verification
    const sigSha = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new Uint8Array(signed.signatureValueBytes)),
    );
    const tsBuilt = await buildSignedMlDsa87TimeStampResp(sigSha);
    const tsVerifyValid = await tsaService.verifyTimestampToken(
      tsBuilt.respDer,
      sigSha,
      tsBuilt.trustedChainPem,
    );
    expect(tsVerifyValid.verified).toBe(true);
    expect(tsVerifyValid.trustChainValid).toBe(true);

    const wrongSigSha = new Uint8Array(32).fill(0x55);
    const tsVerifyMismatch = await tsaService.verifyTimestampToken(
      tsBuilt.respDer,
      wrongSigSha,
      tsBuilt.trustedChainPem,
    );
    expect(tsVerifyMismatch.verified).toBe(false);
    expect(tsVerifyMismatch.imprintMatched).toBe(false);
  }, 20000);

  it('persists ML-DSA-65 metadata, key version, signature, and timestamp evidence via PadesSealingService', async () => {
    const persistedSeals: any[] = [];
    const persistedKeys: any[] = [];
    const storedCerts: any[] = [];

    const mockPrisma: any = {
      organisation: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'org-pqc',
          name: 'PQC Org',
          preferredSigningAlgorithm: 'ML_DSA_65',
          preferredTsaProvider: 'BEATQUANTUM_CNSA',
        }),
      },
      signingCertificate: {
        findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
          return (
            storedCerts.find(
              (c) =>
                c.organisationId === where.organisationId &&
                (!where.algorithm || c.algorithm === where.algorithm) &&
                c.status === 'ACTIVE',
            ) || null
          );
        }),
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          storedCerts.push(data);
          return data;
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      signingKeyVersion: {
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          persistedKeys.push(data);
          return data;
        }),
      },
      agreement: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'agr-pqc-1',
          organisationId: 'org-pqc',
          authorId: '00000000-0000-4000-8000-000000000001',
          title: 'ML-DSA Agreement',
          status: 'COMPLETED',
          signingAlgorithm: 'ML_DSA_65',
          markdownContent: '# Post-Quantum Contract',
          recipients: [
            { id: 'r1', name: 'Signer', email: 's@org.com', role: 'signer', status: 'SIGNED' },
          ],
          author: { name: 'Author', email: 'a@org.com' },
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      documentSeal: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          persistedSeals.push(data);
          return data;
        }),
      },
    };

    const mockAudit: any = { log: vi.fn().mockResolvedValue({}) };
    const tsaMock = new TsaService({ allowMockTimestamp: true });
    vi.spyOn(tsaMock, 'requestTimestamp').mockImplementation(async (sigHex) => {
      const built = await buildSignedMlDsa87TimeStampResp(
        Uint8Array.from(Buffer.from(sigHex, 'hex')),
      );
      return {
        tsaUrl: 'https://tsa.beatquantum.com/cnsa',
        provider: 'BeatQuantum-CNSA',
        providerId: 'BEATQUANTUM_CNSA',
        timestamp: new Date('2026-12-08T00:00:00Z'),
        tokenBase64: Buffer.from(built.respDer).toString('base64'),
        tokenBytes: built.respDer,
        timestampAlgorithm: 'ML_DSA_87',
        quantumResistant: true,
        policyOid: '1.3.6.1.4.1.66626.1.1',
      };
    });

    const sealingService = new PadesSealingService(
      mockPrisma,
      keyCustody,
      tsaMock,
      mockAudit,
      { configured: false } as any,
      'test-master-key-for-pqc-custody-32chars',
    );

    const result = await sealingService.sealAgreement({
      agreementId: 'agr-pqc-1',
      organisationId: 'org-pqc',
      userId: '00000000-0000-4000-8000-000000000001',
    });

    expect(result.status).toBe('SUCCESS');
    expect(result.algorithm).toBe('ML_DSA_65');
    expect(result.quantumResistant).toBe(true);
    expect(result.tsaProvider).toBe('BeatQuantum-CNSA');
    expect(result.timestampAlgorithm).toBe('ML_DSA_87');
    expect(persistedKeys).toHaveLength(1);
    expect(persistedKeys[0].algorithm).toBe('ML_DSA_65');
    expect(persistedKeys[0].keyVersion).toBe(1);
    expect(persistedSeals).toHaveLength(1);
    expect(persistedSeals[0].algorithm).toBe('ML_DSA_65');
    expect(persistedSeals[0].hashAlgorithm).toBe('SHA-512');
    expect(persistedSeals[0].publicKeyRef).toContain('BEGIN PUBLIC KEY');
    expect(persistedSeals[0].signatureValue).toBeTruthy();
    expect(persistedSeals[0].timestampToken).toBeTruthy();
    expect(persistedSeals[0].timestampProvider).toBe('BeatQuantum-CNSA');
    expect(persistedSeals[0].timestampAlgorithm).toBe('ML_DSA_87');
    expect(persistedSeals[0].validationEvidence.quantumResistant).toBe(true);

    // Ensure CertificateService never exposes encryptedPrivateKey
    const certService = new CertificateService(
      mockPrisma,
      keyCustody,
      mockAudit,
      { configured: false } as any,
      'test-master-key-for-pqc-custody-32chars',
    );
    const certList = await certService.generateSelfSigned('org-pqc', 'u-1', {
      name: 'Extra ML-DSA Cert',
      algorithm: 'ML_DSA_65',
    });
    expect((certList.certificate as any).encryptedPrivateKey).toBeUndefined();
    expect((certList.certificate as any).privateKeyPem).toBeUndefined();
  }, 20000);

  it('verifies legacy RSA-2048 signed PDFs as VALID without treating them as broken', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]).drawText('Legacy RSA Signed Agreement', { x: 50, y: 720 });
    const basePdf = await doc.save();

    const rsaKp = await keyCustody.generateKeyPair('RSA_2048');
    const signed = await PdfSignerEngine.signPdf({
      pdfBytes: basePdf,
      certificatePem: '',
      privateKeyPem: rsaKp.privateKeyPem,
      algorithm: 'RSA_2048',
      reason: 'Legacy RSA Compatibility Check',
    });

    const verificationService = new VerificationService(
      {} as any,
      keyCustody,
      undefined,
      undefined,
      { configured: false } as any,
    );

    const report = await verificationService.verifyOffline(signed.signedPdfBytes);
    expect(report.isValid).toBe(true);
    expect(report.status).toBe('VALID');
    expect(report.sealDetails.algorithm).toBe('RSA_2048');
    expect(report.sealDetails.quantumResistant).toBe(false);
    expect(report.cryptographicVerification?.classification).toBe('CLASSICAL_VULNERABLE');
  });
});
