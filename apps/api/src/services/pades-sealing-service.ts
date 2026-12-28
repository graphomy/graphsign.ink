import type { PrismaClient } from '@graphsign/db';
import QRCode from 'qrcode';
import { generateId, generateToken, sha256 } from '../utils/crypto.js';
import { KeyCustodyService, type KeyAlgorithm } from './key-custody-service.js';
import { TsaService, type TsaProviderId } from './tsa-service.js';
import { AuditService, PrismaAuditService } from './audit-service.js';
import { CertificateService } from './certificate-service.js';
import { PdfAssemblyService } from './pdf-assembly-service.js';
import { PdfSignerEngine } from './pdf-signer-engine.js';
import { BadRequestError, NotFoundError } from '../utils/errors.js';
import { SigningClient } from './signing-client.js';
import {
  ALGORITHM_REGISTRY,
  isPostQuantumAlgorithm,
  normalizeAlgorithmId,
} from '../crypto/oids.js';
import { derToPem, parseX509CertificateDer, pemToDer } from '../crypto/asn1.js';

export interface SealAgreementOptions {
  agreementId: string;
  organisationId: string;
  userId?: string;
  certificateId?: string;
  algorithm?: KeyAlgorithm;
  tsaProviderId?: TsaProviderId;
  pdfData?: string | Uint8Array; // Raw or base64 PDF binary
  verificationToken?: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface SealResult {
  sealId: string;
  agreementId: string;
  verificationToken: string;
  verificationUrl: string;
  qrCodeDataUrl: string;
  documentHash: string;
  hashAlgorithm: string;
  padesLevel: string;
  algorithm: string;
  quantumResistant: boolean;
  keyId: string | null;
  keyVersion: number;
  tsaUrl: string;
  tsaProvider: string;
  timestampAlgorithm: string | null;
  tsaTimestamp: Date | null;
  sealedPdfBase64: string;
  status: 'SUCCESS' | 'FAILED';
}

export class PadesSealingService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly keyCustodyService: KeyCustodyService,
    private readonly tsaService: TsaService,
    private readonly auditService: AuditService,
    private readonly signingClient = new SigningClient(),
    private readonly masterKey?: string,
  ) {}

  /**
   * Seals a completed agreement with an embedded CMS cryptographic signature
   * (ML-DSA-65 PQC or legacy RSA/ECDSA), RFC 3161 timestamp, and QR verification badge.
   */
  async sealAgreement(options: SealAgreementOptions): Promise<SealResult> {
    if ('$transaction' in this.prisma && '$executeRaw' in this.prisma) {
      return this.prisma.$transaction(
        async (transaction) => {
          await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${options.agreementId}))`;
          await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`signing:${options.organisationId}`}))`;
          const service = new PadesSealingService(
            transaction as PrismaClient,
            this.keyCustodyService,
            this.tsaService,
            new PrismaAuditService(transaction as PrismaClient),
            this.signingClient,
            this.masterKey,
          );
          return service.sealAgreementUnlocked(options);
        },
        { timeout: 90000 },
      );
    }
    return this.sealAgreementUnlocked(options);
  }

  private async sealAgreementUnlocked(options: SealAgreementOptions): Promise<SealResult> {
    const { agreementId, organisationId, userId, ipAddress, userAgent } = options;

    const agreement = await this.prisma.agreement.findFirst({
      where: { id: agreementId, organisationId, deletedAt: null },
      include: {
        recipients: true,
        author: { select: { name: true, email: true } },
      },
    });

    if (!agreement) {
      throw new NotFoundError('Agreement not found.');
    }

    const meta = (agreement.metadata as Record<string, unknown>) || {};
    if (meta.signedPdfBase64 && meta.verificationToken && this.prisma.documentSeal?.findFirst) {
      const existing = await this.prisma.documentSeal.findFirst({
        where: { agreementId, organisationId, status: 'SUCCESS' },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        const existingMeta = (existing.metadata as Record<string, unknown>) || {};
        return {
          sealId: existing.id,
          agreementId,
          verificationToken: existing.verificationToken,
          verificationUrl: `https://graphsign.ink/verify/${existing.verificationToken}`,
          qrCodeDataUrl: await this.generateQrDataUrl(
            `https://graphsign.ink/verify/${existing.verificationToken}`,
          ),
          documentHash: existing.documentHash,
          hashAlgorithm: (existing as any).hashAlgorithm || 'SHA-256',
          padesLevel: existing.padesLevel,
          algorithm: existing.algorithm,
          quantumResistant: isPostQuantumAlgorithm(existing.algorithm),
          keyId: (existing as any).keyId || null,
          keyVersion: (existing as any).keyVersion || 1,
          tsaUrl: existing.tsaUrl || '',
          tsaProvider:
            (existing as any).timestampProvider ||
            (existingMeta.tsaProvider as string) ||
            'RFC 3161 TSA',
          timestampAlgorithm: (existing as any).timestampAlgorithm || null,
          tsaTimestamp: existing.tsaTimestamp,
          sealedPdfBase64: meta.signedPdfBase64 as string,
          status: 'SUCCESS',
        };
      }
    }

    if (agreement.status !== 'COMPLETED') {
      throw new BadRequestError(
        'An agreement can only be digitally sealed after all required recipients have completed signing.',
      );
    }

    // Resolve desired signing algorithm without silently mutating legacy defaults if org/agreement specified one
    let desiredAlgorithm: KeyAlgorithm | undefined = options.algorithm
      ? normalizeAlgorithmId(options.algorithm) || undefined
      : (agreement as any).signingAlgorithm
        ? normalizeAlgorithmId((agreement as any).signingAlgorithm) || undefined
        : undefined;

    let preferredTsaProvider: TsaProviderId | undefined = options.tsaProviderId;

    if (
      !desiredAlgorithm &&
      !options.certificateId &&
      (this.prisma as any).organisation?.findUnique
    ) {
      const orgPref = await this.prisma.organisation.findUnique({
        where: { id: organisationId },
        select: {
          preferredSigningAlgorithm: true,
          preferredTsaProvider: true,
        } as any,
      });
      if ((orgPref as any)?.preferredSigningAlgorithm) {
        desiredAlgorithm =
          normalizeAlgorithmId((orgPref as any).preferredSigningAlgorithm) || undefined;
      }
      if (!preferredTsaProvider && (orgPref as any)?.preferredTsaProvider) {
        preferredTsaProvider = (orgPref as any).preferredTsaProvider as TsaProviderId;
      }
    }

    // Resolve signing certificate
    let cert: any = null;
    if (options.certificateId && this.prisma.signingCertificate?.findFirst) {
      cert = await this.prisma.signingCertificate.findFirst({
        where: { id: options.certificateId, organisationId, deletedAt: null, status: 'ACTIVE' },
      });
    }

    if (options.certificateId && !cert) {
      throw new NotFoundError('Active signing certificate not found for this organisation.');
    }

    if (!cert && this.prisma.signingCertificate?.findFirst) {
      if (desiredAlgorithm) {
        cert = await this.prisma.signingCertificate.findFirst({
          where: {
            organisationId,
            algorithm: desiredAlgorithm,
            isDefault: true,
            deletedAt: null,
            status: 'ACTIVE',
          },
        });
        if (!cert) {
          cert = await this.prisma.signingCertificate.findFirst({
            where: {
              organisationId,
              algorithm: desiredAlgorithm,
              deletedAt: null,
              status: 'ACTIVE',
            },
            orderBy: { createdAt: 'desc' },
          });
        }
      } else {
        cert = await this.prisma.signingCertificate.findFirst({
          where: { organisationId, isDefault: true, deletedAt: null, status: 'ACTIVE' },
        });
      }
    }

    if (!cert && !desiredAlgorithm && this.prisma.signingCertificate?.findFirst) {
      cert = await this.prisma.signingCertificate.findFirst({
        where: { organisationId, deletedAt: null, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      });
    }

    const effectiveUserId =
      userId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)
        ? userId
        : agreement.authorId;

    if (!cert) {
      const certService = new CertificateService(
        this.prisma,
        this.keyCustodyService,
        this.auditService,
        this.signingClient,
        this.masterKey,
      );
      cert = await certService.getOrCreateDefaultCertificateForCustody(
        organisationId,
        effectiveUserId,
        desiredAlgorithm,
      );
    }

    // Auto-renew expired certificates
    const now = new Date();
    if (cert.validTo && new Date(cert.validTo) <= now) {
      if (options.certificateId) {
        throw new BadRequestError(
          'The selected signing certificate has expired. Please renew or create a new certificate.',
        );
      }
      cert = (
        await new CertificateService(
          this.prisma,
          this.keyCustodyService,
          this.auditService,
          this.signingClient,
          this.masterKey,
        ).generateSelfSignedInternal(organisationId, agreement.authorId, {
          name: `${cert.name} (Renewed)`,
          algorithm: (normalizeAlgorithmId(cert.algorithm) || 'ML_DSA_65') as KeyAlgorithm,
          validityDays: 730,
          setAsDefault: true,
        })
      ).certificate;
    }

    // Legacy non-DER certificate strings must be renewed before digitally signing new documents
    if (
      cert.type === 'SELF_SIGNED' &&
      !Buffer.from(cert.certificatePem.replace(/-----[^-]+-----|\s/g, ''), 'base64')
        .subarray(0, 1)
        .equals(Buffer.from([0x30]))
    ) {
      if (options.certificateId) {
        throw new BadRequestError(
          'This legacy certificate must be renewed before digitally signing new documents.',
        );
      }
      cert = (
        await new CertificateService(
          this.prisma,
          this.keyCustodyService,
          this.auditService,
          this.signingClient,
          this.masterKey,
        ).generateSelfSignedInternal(organisationId, agreement.authorId, {
          name: 'Document Signing Certificate',
          algorithm: desiredAlgorithm || normalizeAlgorithmId(cert.algorithm) || 'ML_DSA_65',
          validityDays: 730,
          setAsDefault: true,
        })
      ).certificate;
    }

    const verificationToken =
      (meta.verificationToken as string) ||
      options.verificationToken ||
      `GS-${generateToken(4).toLowerCase()}`;
    const verificationUrl = `https://graphsign.ink/verify/${verificationToken}`;
    const qrCodeDataUrl = await this.generateQrDataUrl(verificationUrl);

    const envelopeId =
      (meta.envelopeId as string) ||
      (agreement as any).envelopeId ||
      `ENV-${agreement.id.replace(/-/g, '').toUpperCase()}`;

    const pdfAssembly = new PdfAssemblyService();
    const existingPdfBase64 =
      (meta.fileData as string | undefined) ||
      (meta.fileBase64 as string | undefined) ||
      (typeof options.pdfData === 'string' ? options.pdfData : undefined) ||
      (meta.signedPdfBase64 as string | undefined);
    const existingPdfBytes = options.pdfData instanceof Uint8Array ? options.pdfData : undefined;

    const rawFields = agreement.fields as any;
    const fieldsList = Array.isArray(rawFields?.fields)
      ? rawFields.fields
      : Array.isArray(agreement.fields)
        ? agreement.fields
        : [];

    const recipientsList =
      Array.isArray(agreement.recipients) && agreement.recipients.length > 0
        ? agreement.recipients
        : Array.isArray(rawFields?.recipients)
          ? rawFields.recipients
          : [];

    let sealAlgorithm: KeyAlgorithm =
      normalizeAlgorithmId(cert.algorithm) || desiredAlgorithm || 'RSA_2048';
    const keyVersion = this.keyCustodyService.identifyKeyVersion(cert);
    const keyId: string = cert.pkcs11KeyId || cert.id;
    const isPqc = isPostQuantumAlgorithm(sealAlgorithm);

    const assembledPdfBytes = await pdfAssembly.assembleCompletedDocument({
      agreementTitle: agreement.title,
      envelopeId,
      markdownContent: agreement.markdownContent,
      existingPdfBytes,
      existingPdfBase64,
      fields: fieldsList,
      recipients: recipientsList as any[],
      sealDetails: {
        verificationToken,
        verificationUrl,
        documentHash: 'PENDING_SEAL',
        tsaTimestamp: null,
        tsaProvider: isPqc
          ? 'Post-Quantum RFC 3161 Timestamp (BeatQuantum TSA)'
          : 'Timestamp evidence is recorded in the final digital signature',
        signerName: cert.name,
        subjectDn: cert.subjectDn,
        issuerDn: cert.issuerDn,
        algorithm: sealAlgorithm,
        padesLevel: 'PENDING',
      },
    });

    let sealedPdfBase64: string;
    let sealedPdfBytes: Uint8Array;
    let sealPadesLevel = cert.padesLevel || 'B_T';
    let hashAlgorithm: string = ALGORITHM_REGISTRY[sealAlgorithm].digestAlgorithm;
    let signatureValueBase64: string | null = null;
    let publicKeyRef: string | null = cert.publicKeyPem || null;
    let signedBytesDigestHex: string | null = null;
    let tsaResult: {
      tsaUrl: string;
      timestamp: Date | null;
      provider: string;
      tokenBase64?: string | null;
      timestampAlgorithm?: string | null;
      policyOid?: string;
      serialNumber?: string;
      isMock?: boolean;
    } = {
      tsaUrl: '',
      timestamp: null,
      provider: 'None',
    };

    const useExternalSigningService = this.signingClient.configured && !isPqc;

    if (useExternalSigningService) {
      const signed = await this.signingClient.sign({
        pdfBase64: Buffer.from(assembledPdfBytes).toString('base64'),
        organisationId,
        certificateId: cert.id,
        certificatePem: cert.certificatePem,
        verificationToken,
        selfSigned: cert.type === 'SELF_SIGNED',
        tsaUrl: cert.tsaUrl,
      });
      sealedPdfBase64 = signed.pdfBase64;
      sealedPdfBytes = Buffer.from(sealedPdfBase64, 'base64');
      sealAlgorithm = (normalizeAlgorithmId(signed.algorithm) || signed.algorithm) as KeyAlgorithm;
      sealPadesLevel = signed.padesLevel;
      tsaResult = {
        tsaUrl: cert.tsaUrl || '',
        timestamp: signed.timestamp ? new Date(signed.timestamp) : null,
        provider: signed.timestamp ? 'RFC 3161 verified' : 'No trusted timestamp',
      };
      if (cert.certificatePem !== signed.certificatePem && this.prisma.signingCertificate?.update) {
        await this.prisma.signingCertificate.update({
          where: { id: cert.id },
          data: {
            certificatePem: signed.certificatePem,
            keyFingerprint: await sha256(signed.certificatePem),
            subjectDn: signed.subjectDn,
            issuerDn: signed.issuerDn,
            serialNumber: signed.serialNumber,
            validFrom: new Date(signed.validFrom),
            validTo: new Date(signed.validTo),
            algorithm: signed.algorithm,
          },
        });
      }
    } else {
      const shouldTimestamp = cert.padesLevel !== 'B_B';
      const privateKeyPem = await this.resolvePrivateKeyPem(
        cert,
        organisationId,
        keyId,
        sealAlgorithm,
        keyVersion,
      );

      const signResult = await PdfSignerEngine.signPdf({
        pdfBytes: assembledPdfBytes,
        certificatePem: cert.certificatePem,
        privateKeyPem,
        algorithm: sealAlgorithm,
        reason: `Cryptographically sealed (${sealAlgorithm}) by ${cert.name || 'graphsign.ink'}`,
        contactInfo: verificationUrl,
        requestTimestamp: shouldTimestamp
          ? async (signatureBytes: Uint8Array) => {
              // ETSI EN 319 142 PAdES-T: timestamp over the actual digital signature value bytes
              const sigHash = await sha256(signatureBytes);
              const tsa = await this.tsaService.requestTimestamp(sigHash, {
                overrideUrl: cert.tsaUrl || undefined,
                providerId: preferredTsaProvider,
                pqcPreferred: isPqc,
                hashAlgorithm: 'SHA-256',
              });
              tsaResult = {
                tsaUrl: tsa.tsaUrl || '',
                timestamp: tsa.timestamp,
                provider: tsa.provider,
                tokenBase64: tsa.tokenBase64,
                timestampAlgorithm: tsa.timestampAlgorithm || null,
                policyOid: tsa.policyOid,
                serialNumber: tsa.serialNumber,
                isMock: tsa.isMock,
              };
              return (
                tsa.tokenBytes || (tsa.tokenBase64 ? Buffer.from(tsa.tokenBase64, 'base64') : null)
              );
            }
          : undefined,
      });

      sealAlgorithm = signResult.algorithm;
      hashAlgorithm = signResult.hashAlgorithm;
      signatureValueBase64 = signResult.signatureValueBase64;
      signedBytesDigestHex = signResult.signedBytesDigestHex;
      sealPadesLevel = tsaResult.timestamp ? cert.padesLevel || 'B_T' : 'B_B';
      sealedPdfBase64 = signResult.signedPdfBase64;
      sealedPdfBytes = signResult.signedPdfBytes;

      if (!publicKeyRef && signResult.certificatePem.includes('BEGIN CERTIFICATE')) {
        try {
          const parsedCert = parseX509CertificateDer(pemToDer(signResult.certificatePem));
          publicKeyRef = derToPem(parsedCert.spkiDer, 'PUBLIC KEY');
        } catch {
          publicKeyRef = cert.certificatePem;
        }
      }
    }

    const documentHash = await sha256(sealedPdfBytes);
    const sealId = generateId();
    const quantumResistant = isPostQuantumAlgorithm(sealAlgorithm);

    const validationEvidence = {
      algorithm: sealAlgorithm,
      standard: ALGORITHM_REGISTRY[sealAlgorithm]?.standard || sealAlgorithm,
      quantumResistant,
      hashAlgorithm,
      signedBytesDigestHex,
      keyId,
      keyVersion,
      tsaProvider: tsaResult.provider,
      tsaAlgorithm: tsaResult.timestampAlgorithm || null,
      tsaQuantumResistant: tsaResult.timestampAlgorithm
        ? isPostQuantumAlgorithm(tsaResult.timestampAlgorithm)
        : false,
      tsaPolicyOid: tsaResult.policyOid || null,
      tsaSerialNumber: tsaResult.serialNumber || null,
      isMockTimestamp: Boolean(tsaResult.isMock),
    };

    const sealData = {
      id: sealId,
      organisationId,
      agreementId,
      certificateId: cert.id,
      algorithm: sealAlgorithm,
      keyId,
      keyVersion,
      publicKeyRef: publicKeyRef || cert.certificatePem,
      hashAlgorithm,
      signatureValue: signatureValueBase64,
      padesLevel: sealPadesLevel,
      tsaUrl: tsaResult.tsaUrl,
      tsaTimestamp: tsaResult.timestamp,
      timestampToken: tsaResult.tokenBase64 || null,
      timestampProvider: tsaResult.provider,
      timestampAlgorithm: tsaResult.timestampAlgorithm || null,
      documentHash,
      sealedFileUrl: agreement.fileUrl || null,
      verificationToken,
      verificationStatus: 'VALID',
      validationEvidence,
      signerId: effectiveUserId,
      status: 'SUCCESS' as const,
      metadata: {
        signerName: cert.name,
        subjectDn: cert.subjectDn,
        issuerDn: cert.issuerDn,
        tsaProvider: tsaResult.provider,
        tsaAlgorithm: tsaResult.timestampAlgorithm || null,
        quantumResistant,
        keyId,
        keyVersion,
        hashAlgorithm,
        qrCodeGenerated: true,
        verificationUrl,
        signatureFormat: 'PDF_CMS',
      },
    };

    let seal = sealData as any;
    if ((this.prisma as any).documentSeal?.findFirst && (this.prisma as any).documentSeal?.create) {
      const existingSealRecord = await (this.prisma as any).documentSeal.findFirst({
        where: {
          OR: [{ agreementId }, { verificationToken }],
        },
        orderBy: { createdAt: 'desc' },
      });

      if (existingSealRecord) {
        seal = await (this.prisma as any).documentSeal.update({
          where: { id: existingSealRecord.id },
          data: {
            ...sealData,
            id: existingSealRecord.id,
          },
        });
      } else {
        seal = await (this.prisma as any).documentSeal.create({
          data: sealData,
        });
      }
    }

    if (this.prisma.agreement?.update) {
      await this.prisma.agreement.update({
        where: { id: agreement.id },
        data: {
          mimeType: 'application/pdf',
          signingAlgorithm: sealAlgorithm,
          metadata: {
            ...meta,
            signedPdfBase64: sealedPdfBase64,
            sealedPdfBase64,
            envelopeId,
            verificationToken,
            documentHash,
            hashAlgorithm,
            algorithm: sealAlgorithm,
            quantumResistant,
            keyId,
            keyVersion,
            tsaProvider: tsaResult.provider,
            timestampAlgorithm: tsaResult.timestampAlgorithm || null,
            padesLevel: sealPadesLevel,
            sealingStatus: 'READY',
            sealedAt: new Date().toISOString(),
          },
        } as any,
      });
    }

    await this.auditService.log({
      organisationId,
      userId,
      action: 'DOCUMENT_SEALED',
      resourceType: 'agreement',
      resourceId: agreementId,
      metadata: {
        sealId: seal.id,
        verificationToken,
        documentHash,
        hashAlgorithm,
        padesLevel: seal.padesLevel,
        algorithm: sealAlgorithm,
        quantumResistant,
        keyId,
        keyVersion,
        tsaUrl: tsaResult.tsaUrl,
        tsaProvider: tsaResult.provider,
        timestampAlgorithm: tsaResult.timestampAlgorithm || null,
        tsaTimestamp: tsaResult.timestamp?.toISOString(),
      },
      ipAddress,
      userAgent,
    });

    return {
      sealId: seal.id,
      agreementId,
      verificationToken,
      verificationUrl,
      qrCodeDataUrl,
      documentHash,
      hashAlgorithm,
      padesLevel: sealPadesLevel,
      algorithm: sealAlgorithm,
      quantumResistant,
      keyId,
      keyVersion,
      tsaUrl: tsaResult.tsaUrl,
      tsaProvider: tsaResult.provider,
      timestampAlgorithm: tsaResult.timestampAlgorithm || null,
      tsaTimestamp: tsaResult.timestamp,
      sealedPdfBase64,
      status: 'SUCCESS',
    };
  }

  /**
   * Decrypts the stored tenant signing key if persisted.
   * For pre-migration records without an encrypted private key, only returns an ephemeral key
   * when no valid X.509 cert is paired (otherwise rejects/forces cert+key renewal in PdfSignerEngine).
   */
  private async resolvePrivateKeyPem(
    cert: any,
    organisationId: string,
    keyId: string,
    algorithm: KeyAlgorithm,
    keyVersion: number,
  ): Promise<string> {
    if (cert.encryptedPrivateKey) {
      return this.keyCustodyService.decryptPrivateKeyFromStorage(
        cert.encryptedPrivateKey,
        { organisationId, keyId, algorithm, keyVersion },
        this.masterKey,
      );
    }
    const keys = await this.keyCustodyService.generateKeyPair(algorithm, { keyVersion });
    return keys.privateKeyPem;
  }

  /**
   * Batch seals multiple agreements (FR-012 Stories / INK-132).
   */
  async batchSeal(
    organisationId: string,
    userId: string,
    agreementIds: string[],
    certificateId?: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    if (!agreementIds || agreementIds.length === 0) {
      throw new BadRequestError('No agreements specified for batch sealing.');
    }

    if (agreementIds.length > 100) {
      throw new BadRequestError('Batch sealing exceeds maximum limit of 100 documents per job.');
    }

    const results: Array<{
      agreementId: string;
      success: boolean;
      seal?: SealResult;
      error?: string;
    }> = [];

    for (const agreementId of agreementIds) {
      try {
        const seal = await this.sealAgreement({
          agreementId,
          organisationId,
          userId,
          certificateId,
          ipAddress,
          userAgent,
        });
        results.push({ agreementId, success: true, seal });
      } catch (err) {
        results.push({
          agreementId,
          success: false,
          error: (err as Error).message,
        });
      }
    }

    const successfulCount = results.filter((r) => r.success).length;

    await this.auditService.log({
      organisationId,
      userId,
      action: 'BATCH_SEAL_COMPLETED',
      resourceType: 'agreement',
      resourceId: agreementIds[0]!,
      metadata: {
        total: agreementIds.length,
        successfulCount,
        failedCount: agreementIds.length - successfulCount,
      },
      ipAddress,
      userAgent,
    });

    return {
      total: agreementIds.length,
      successfulCount,
      failedCount: agreementIds.length - successfulCount,
      results,
    };
  }

  private async generateQrDataUrl(text: string): Promise<string> {
    try {
      return await QRCode.toDataURL(text, {
        width: 160,
        margin: 1,
        color: { dark: '#000000', light: '#ffffff' },
      });
    } catch {
      try {
        const svg = await QRCode.toString(text, { type: 'svg', margin: 1 });
        return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
      } catch {
        return '';
      }
    }
  }
}
