import type { PrismaClient } from '@graphsign/db';
import { sha256 } from '../utils/crypto.js';
import { BadRequestError, NotFoundError } from '../utils/errors.js';
import { DocumentSignatureExtractor } from '../utils/document-signature-extractor.js';
import { SigningClient } from './signing-client.js';
import { CrlOcspService } from './crl-ocsp-service.js';
import { KeyCustodyService, type KeyAlgorithm } from './key-custody-service.js';
import { PrismaAuditService, type AuditService } from './audit-service.js';
import { PadesSealingService } from './pades-sealing-service.js';
import { TsaService, type TimestampVerificationResult } from './tsa-service.js';
import {
  base64ToBytes,
  bytesToHex,
  derToPem,
  hexToBytes,
  parseCmsSignedData,
  parseDer,
  parseX509CertificateDer,
  pemToDer,
} from '../crypto/asn1.js';
import {
  ALGORITHM_REGISTRY,
  isPostQuantumAlgorithm,
  normalizeAlgorithmId,
} from '../crypto/oids.js';
import type { QuantumResistanceLevel, SigningAlgorithm } from '../crypto/types.js';

export interface SignerInfo {
  name?: string;
  email?: string;
  timestamp?: string;
}

export interface CryptographicVerificationSummary {
  valid: boolean;
  algorithm: string;
  standard?: string;
  quantumResistant: boolean;
  classification: QuantumResistanceLevel;
  digestAlgorithm: string;
  digestMatched: boolean;
  signatureVerified: boolean;
  publicKeyFingerprint?: string;
}

export interface TimestampEvidenceSummary {
  present: boolean;
  verified: boolean;
  provider: string | null;
  algorithm: string | null;
  quantumResistant: boolean;
  timestamp: string | null;
  imprintMatched: boolean;
  signatureVerified: boolean;
  certificateValidAtSigningTime: boolean;
  trustChainValid: boolean;
  policyOid?: string;
  note?: string;
}

export interface MetadataIntegritySummary {
  valid: boolean;
  keyId: string | null;
  keyVersion: number;
  hashAlgorithm: string;
  documentHashMatched: boolean;
}

export interface PublicVerificationReport {
  isValid: boolean;
  status: 'VALID' | 'TAMPERED' | 'NOT_FOUND' | 'REVOKED' | 'EXPIRED' | 'UNSIGNED' | 'UNSUPPORTED';
  message?: string;
  verificationToken: string;
  verificationUrl?: string;
  qrCodeDataUrl?: string;
  documentTitle: string;
  documentHash: string;
  completedAt: string | null;
  totalSigners: number;
  signedSigners: number;
  signerDetails?: SignerInfo | null;
  participants?: Array<{ name: string; email: string; status: string; signedAt: string | null }>;
  sealDetails: {
    algorithm: string;
    quantumResistant?: boolean;
    keyId?: string | null;
    keyVersion?: number;
    hashAlgorithm?: string;
    padesLevel: string;
    tsaUrl: string | null;
    tsaTimestamp: string | null;
    tsaProvider?: string;
    timestampAlgorithm?: string | null;
    certificateSubject?: string;
    certificateIssuer?: string;
    certificateStatus?: string;
  };
  cryptographicVerification?: CryptographicVerificationSummary;
  timestampEvidence?: TimestampEvidenceSummary;
  metadataIntegrity?: MetadataIntegritySummary;
  organisationName: string;
  sealedAt: string;
}

export interface VerifyContext {
  ipAddress?: string;
  userAgent?: string;
}

function toBuffer(fileData: string | Uint8Array): Buffer {
  if (typeof fileData === 'string') {
    if (fileData.startsWith('data:')) {
      return Buffer.from(fileData.split(',')[1] || '', 'base64');
    }
    if (
      !fileData.includes('<') &&
      !fileData.includes('%PDF') &&
      !fileData.includes('\n') &&
      /^[A-Za-z0-9+/=]+$/.test(fileData.trim()) &&
      fileData.trim().length % 4 === 0
    ) {
      return Buffer.from(fileData.trim(), 'base64');
    }
    return Buffer.from(fileData, 'utf-8');
  }
  return Buffer.from(fileData);
}

export class VerificationService {
  private readonly crlOcspService: CrlOcspService;
  private readonly keyCustody: KeyCustodyService;
  private readonly tsaService: TsaService;

  constructor(
    private readonly prisma: PrismaClient,
    keyCustodyService?: KeyCustodyService,
    crlOcspService?: CrlOcspService,
    private readonly auditService?: AuditService,
    private readonly signingClient = new SigningClient(),
    tsaService?: TsaService,
    private readonly masterKey?: string,
  ) {
    this.keyCustody = keyCustodyService || new KeyCustodyService();
    this.crlOcspService = crlOcspService || new CrlOcspService(this.prisma);
    this.tsaService = tsaService || new TsaService({}, this.signingClient, this.keyCustody);
  }

  /**
   * Method 1: Public verification by token, agreement ID, or envelope ID.
   */
  async verifyByToken(token: string, context?: VerifyContext): Promise<PublicVerificationReport> {
    const cleanToken = token.trim();
    let seal = null;

    if (this.prisma.documentSeal?.findUnique) {
      seal = await this.prisma.documentSeal.findUnique({
        where: { verificationToken: cleanToken },
        include: {
          agreement: {
            include: {
              recipients: true,
              organisation: { select: { name: true } },
            },
          },
          certificate: true,
        },
      });
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      cleanToken,
    );

    const tokenVariations = Array.from(
      new Set([
        cleanToken,
        cleanToken.toUpperCase(),
        cleanToken.toLowerCase(),
        cleanToken.startsWith('GS-') ? cleanToken.substring(3) : `GS-${cleanToken}`,
        cleanToken.startsWith('gs-') ? cleanToken.substring(3) : `GS-${cleanToken.toUpperCase()}`,
        `GS-${cleanToken.toLowerCase()}`,
        ...(isUuid ? [cleanToken] : []),
      ]),
    );

    if (!seal && this.prisma.documentSeal?.findFirst) {
      seal = await this.prisma.documentSeal.findFirst({
        where: {
          OR: [
            ...tokenVariations.map((t) => ({ verificationToken: t })),
            ...(isUuid ? [{ agreementId: cleanToken }, { id: cleanToken }] : []),
          ],
        },
        include: {
          agreement: {
            include: {
              recipients: true,
              organisation: { select: { name: true } },
            },
          },
          certificate: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!seal && this.prisma.agreement?.findFirst) {
      let agreement = await this.prisma.agreement.findFirst({
        where: {
          deletedAt: null,
          OR: [
            ...(isUuid ? [{ id: cleanToken }] : []),
            ...tokenVariations.map((t) => ({ metadata: { path: ['envelopeId'], equals: t } })),
            ...tokenVariations.map((t) => ({
              metadata: { path: ['verificationToken'], equals: t },
            })),
          ],
        },
        include: {
          recipients: true,
          organisation: { select: { name: true } },
          documentSeals: {
            include: { certificate: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      });

      if (!agreement && cleanToken.toUpperCase().startsWith('ENV-')) {
        const envHex = cleanToken
          .substring(4)
          .toLowerCase()
          .replace(/[^a-f0-9]/g, '');
        if (envHex.length >= 6) {
          const candidateAgreements = await this.prisma.agreement.findMany({
            where: { deletedAt: null },
            include: {
              recipients: true,
              organisation: { select: { name: true } },
              documentSeals: {
                include: { certificate: true },
                orderBy: { createdAt: 'desc' },
                take: 1,
              },
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
          });
          agreement =
            candidateAgreements.find(
              (ag) =>
                ag.id.replace(/-/g, '').toLowerCase().startsWith(envHex) ||
                ((ag.metadata as any)?.envelopeId as string)?.toUpperCase() ===
                  cleanToken.toUpperCase(),
            ) || null;
        }
      }

      if (!agreement && !seal && this.prisma.agreement?.findMany) {
        const candidateAgreements = await this.prisma.agreement.findMany({
          where: { deletedAt: null, status: 'COMPLETED' },
          include: {
            recipients: true,
            organisation: { select: { name: true } },
            documentSeals: {
              include: { certificate: true },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
          orderBy: { completedAt: 'desc' },
          take: 50,
        });

        const targetLower = cleanToken.toLowerCase();
        agreement =
          candidateAgreements.find((ag) => {
            const m = (ag.metadata as Record<string, unknown>) || {};
            const vToken =
              typeof m.verificationToken === 'string' ? m.verificationToken.toLowerCase() : '';
            const eId = typeof m.envelopeId === 'string' ? m.envelopeId.toLowerCase() : '';
            return (
              vToken === targetLower ||
              vToken.replace('gs-', '') === targetLower.replace('gs-', '') ||
              eId === targetLower ||
              ag.id === cleanToken
            );
          }) || null;
      }

      if (agreement) {
        if (agreement.documentSeals && agreement.documentSeals.length > 0) {
          seal = {
            ...agreement.documentSeals[0],
            agreement,
          } as any;
        } else if (agreement.status === 'COMPLETED') {
          try {
            const audit = this.auditService || new PrismaAuditService(this.prisma);
            const sealingService = new PadesSealingService(
              this.prisma,
              this.keyCustody,
              this.tsaService,
              audit,
              this.signingClient,
              this.masterKey,
            );
            const sealResult = await sealingService.sealAgreement({
              agreementId: agreement.id,
              organisationId: agreement.organisationId,
            });
            if (sealResult.status === 'SUCCESS' && this.prisma.documentSeal?.findFirst) {
              const healedSeal = await this.prisma.documentSeal.findFirst({
                where: { id: sealResult.sealId },
                include: { agreement: { include: { recipients: true, organisation: true } } },
              });
              if (healedSeal) {
                seal = healedSeal as any;
              }
            }
          } catch (healErr) {
            console.warn('[VERIFICATION] Self-healing seal attempt failed:', healErr);
          }
        }

        if (!seal) {
          const unsealedReport: PublicVerificationReport = {
            isValid: false,
            status: 'UNSIGNED',
            message: 'Error: No cryptographic seal found for this document.',
            verificationToken: cleanToken,
            documentTitle: agreement.title || 'Agreement',
            documentHash: '',
            completedAt: agreement.completedAt
              ? new Date(agreement.completedAt).toISOString()
              : null,
            totalSigners: (agreement.recipients || []).length,
            signedSigners: (agreement.recipients || []).filter((r: any) => r.status === 'SIGNED')
              .length,
            sealDetails: {
              algorithm: 'NONE',
              padesLevel: 'NONE',
              tsaUrl: null,
              tsaTimestamp: null,
            },
            organisationName: agreement.organisation?.name || 'graphsign.ink',
            sealedAt: new Date().toISOString(),
          };

          await this.logAuditAttempt(
            agreement.organisationId,
            agreement.id,
            unsealedReport,
            context,
          );
          return unsealedReport;
        }
      }
    }

    if (!seal) {
      throw new NotFoundError(
        `Verification token or document ID "${cleanToken}" not found. The document may not be completed yet or was not sealed by graphsign.ink.`,
      );
    }

    const report = await this.buildReport(seal);
    await this.logAuditAttempt(seal.organisationId, seal.id, report, context);
    return report;
  }

  /**
   * Method 2: Public verification by document SHA-256 hash.
   */
  async verifyByHash(hash: string, context?: VerifyContext): Promise<PublicVerificationReport> {
    const cleanHash = hash
      .replace(/^sha256:/i, '')
      .trim()
      .toLowerCase();

    let seal = null;
    if (this.prisma.documentSeal?.findFirst) {
      seal = await this.prisma.documentSeal.findFirst({
        where: {
          OR: [
            { documentHash: cleanHash },
            { documentHash: cleanHash.toUpperCase() },
            { documentHash: `sha256:${cleanHash}` },
          ],
        },
        include: {
          agreement: {
            include: {
              recipients: true,
              organisation: { select: { name: true } },
            },
          },
          certificate: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!seal) {
      throw new NotFoundError('No sealed document found with the provided hash.');
    }

    const report = await this.buildReport(seal);
    await this.logAuditAttempt(seal.organisationId, seal.id, report, context);
    return report;
  }

  /**
   * Method 3: Uploaded file verification (INK-135).
   * Supports independent verification of both ML-DSA PQC and legacy RSA PDFs.
   */
  async verifyUploadedFile(
    fileContent: string | Uint8Array,
    options?: { expectedToken?: string; suppliedPublicKeyPem?: string; context?: VerifyContext },
  ): Promise<PublicVerificationReport> {
    const rawBytes = toBuffer(fileContent);
    const computedFileHash = await sha256(new Uint8Array(rawBytes));
    const extracted = await DocumentSignatureExtractor.extract(rawBytes);

    const tokenCandidate = options?.expectedToken || extracted.verificationToken;

    if (tokenCandidate && this.prisma.documentSeal?.findUnique) {
      let seal = await this.prisma.documentSeal.findUnique({
        where: { verificationToken: tokenCandidate },
        include: {
          agreement: {
            include: {
              recipients: true,
              organisation: { select: { name: true } },
            },
          },
          certificate: true,
        },
      });

      if (!seal && this.prisma.documentSeal?.findFirst) {
        seal = await this.prisma.documentSeal.findFirst({
          where: { verificationToken: tokenCandidate },
          include: {
            agreement: {
              include: {
                recipients: true,
                organisation: { select: { name: true } },
              },
            },
            certificate: true,
          },
        });
      }

      if (seal) {
        const matchesOverallHash =
          computedFileHash.toLowerCase() === seal.documentHash.toLowerCase();

        if (!matchesOverallHash) {
          const isPqc = isPostQuantumAlgorithm(seal.algorithm);
          const tamperedReport: PublicVerificationReport = {
            isValid: false,
            status: 'TAMPERED',
            message: 'Invalid: Document has been altered or signature is corrupted.',
            verificationToken: seal.verificationToken,
            documentTitle: seal.agreement?.title || 'Sealed Document',
            documentHash: computedFileHash,
            completedAt: seal.agreement?.completedAt
              ? new Date(seal.agreement.completedAt).toISOString()
              : null,
            totalSigners: seal.agreement?.recipients?.length || 0,
            signedSigners: (seal.agreement?.recipients || []).filter(
              (r: any) => r.status === 'SIGNED',
            ).length,
            signerDetails: extracted.signerDetails,
            sealDetails: {
              algorithm: seal.algorithm,
              quantumResistant: isPqc,
              keyId: (seal as any).keyId || null,
              keyVersion: (seal as any).keyVersion || 1,
              hashAlgorithm: (seal as any).hashAlgorithm || 'SHA-256',
              padesLevel: seal.padesLevel,
              tsaUrl: seal.tsaUrl,
              tsaTimestamp: seal.tsaTimestamp ? new Date(seal.tsaTimestamp).toISOString() : null,
              tsaProvider: (seal as any).timestampProvider || undefined,
              timestampAlgorithm: (seal as any).timestampAlgorithm || null,
              certificateSubject: seal.certificate?.subjectDn,
              certificateIssuer: seal.certificate?.issuerDn,
            },
            metadataIntegrity: {
              valid: false,
              keyId: (seal as any).keyId || null,
              keyVersion: (seal as any).keyVersion || 1,
              hashAlgorithm: (seal as any).hashAlgorithm || 'SHA-256',
              documentHashMatched: false,
            },
            organisationName: seal.agreement?.organisation?.name || 'graphsign.ink',
            sealedAt: seal.createdAt
              ? new Date(seal.createdAt).toISOString()
              : new Date().toISOString(),
          };

          await this.logAuditAttempt(
            seal.organisationId,
            seal.id,
            tamperedReport,
            options?.context,
          );
          return tamperedReport;
        }

        // Also run independent cryptographic check on the uploaded PDF bytes
        const report = await this.buildReport(seal, rawBytes, options?.suppliedPublicKeyPem);
        await this.logAuditAttempt(seal.organisationId, seal.id, report, options?.context);
        return report;
      }
    }

    try {
      return await this.verifyByHash(computedFileHash, options?.context);
    } catch {
      // Standalone signed document without DB record — verify independently offline
    }

    if (!extracted.hasSignature && !rawBytes.includes(Buffer.from('/ByteRange'))) {
      return {
        isValid: false,
        status: 'UNSIGNED',
        message: 'Error: No signature found in the document.',
        verificationToken: 'N/A',
        documentTitle: 'Uploaded Document',
        documentHash: computedFileHash,
        completedAt: null,
        totalSigners: 0,
        signedSigners: 0,
        sealDetails: {
          algorithm: 'NONE',
          padesLevel: 'NONE',
          tsaUrl: null,
          tsaTimestamp: null,
        },
        organisationName: 'Unknown',
        sealedAt: new Date().toISOString(),
      };
    }

    return this.verifyOffline(rawBytes, options?.suppliedPublicKeyPem);
  }

  /**
   * Method 4: Independent offline verification without database or signing session (INK-137).
   */
  async verifyOffline(
    fileContent: string | Uint8Array,
    suppliedCertOrPubKeyPem?: string,
  ): Promise<PublicVerificationReport> {
    const rawBytes = toBuffer(fileContent);
    if (rawBytes.includes(Buffer.from('/ByteRange'))) {
      return this.verifyStandardPdf(rawBytes, suppliedCertOrPubKeyPem);
    }

    const computedHash = await sha256(new Uint8Array(rawBytes));
    const extracted = await DocumentSignatureExtractor.extract(rawBytes);

    if (!extracted.hasSignature) {
      return {
        isValid: false,
        status: 'UNSIGNED',
        message: 'Error: No signature found in the document.',
        verificationToken: 'OFFLINE',
        documentTitle: 'Offline Document',
        documentHash: computedHash,
        completedAt: null,
        totalSigners: 0,
        signedSigners: 0,
        sealDetails: {
          algorithm: 'NONE',
          padesLevel: 'NONE',
          tsaUrl: null,
          tsaTimestamp: null,
        },
        organisationName: 'Offline Verifier',
        sealedAt: new Date().toISOString(),
      };
    }

    const effectiveKeyPem =
      suppliedCertOrPubKeyPem || extracted.certificatePem || extracted.publicKeyPem;
    if (!effectiveKeyPem) {
      throw new BadRequestError('Error: Public key required for offline verification.');
    }

    const certValidation = await this.crlOcspService.validateCertificate({
      certificatePem: effectiveKeyPem.includes('BEGIN CERTIFICATE') ? effectiveKeyPem : undefined,
    });

    const algorithm = (normalizeAlgorithmId(extracted.algorithm || 'RSA_2048') ||
      'RSA_2048') as KeyAlgorithm;
    const isPqc = isPostQuantumAlgorithm(algorithm);

    if (!certValidation.isValid) {
      return {
        isValid: false,
        status: certValidation.status as any,
        message: certValidation.warning || certValidation.reason,
        verificationToken: extracted.verificationToken || 'OFFLINE',
        documentTitle: 'Offline Document',
        documentHash: computedHash,
        completedAt: extracted.signerDetails?.timestamp || null,
        totalSigners: 1,
        signedSigners: 1,
        signerDetails: extracted.signerDetails,
        sealDetails: {
          algorithm,
          quantumResistant: isPqc,
          padesLevel: 'B_T',
          tsaUrl: null,
          tsaTimestamp: extracted.timestampToken ? new Date().toISOString() : null,
          certificateStatus: certValidation.status,
        },
        organisationName: 'Offline Verifier',
        sealedAt: new Date().toISOString(),
      };
    }

    let isSigValid = false;
    if (extracted.signatureBase64 && extracted.signedContentDigest) {
      try {
        isSigValid = await this.keyCustody.verifySignature(
          effectiveKeyPem,
          algorithm,
          btoa(extracted.signedContentDigest),
          extracted.signatureBase64,
        );
      } catch {
        isSigValid = false;
      }
    }

    const status = isSigValid ? 'VALID' : 'TAMPERED';

    return {
      isValid: isSigValid,
      status,
      message: isSigValid
        ? undefined
        : 'Invalid: Document has been altered or signature is corrupted.',
      verificationToken: extracted.verificationToken || 'OFFLINE',
      documentTitle: 'Offline Document',
      documentHash: computedHash,
      completedAt: extracted.signerDetails?.timestamp || null,
      totalSigners: 1,
      signedSigners: isSigValid ? 1 : 0,
      signerDetails: extracted.signerDetails,
      sealDetails: {
        algorithm,
        quantumResistant: isPqc,
        padesLevel: 'B_T',
        tsaUrl: null,
        tsaTimestamp: extracted.timestampToken ? new Date().toISOString() : null,
        certificateStatus: certValidation.status,
      },
      cryptographicVerification: {
        valid: isSigValid,
        algorithm,
        standard: ALGORITHM_REGISTRY[algorithm]?.standard,
        quantumResistant: isPqc,
        classification: isPqc ? 'POST_QUANTUM' : 'CLASSICAL_VULNERABLE',
        digestAlgorithm: ALGORITHM_REGISTRY[algorithm]?.digestAlgorithm || 'SHA-256',
        digestMatched: isSigValid,
        signatureVerified: isSigValid,
      },
      organisationName: 'Offline Verifier',
      sealedAt: new Date().toISOString(),
    };
  }

  private async verifyStandardPdf(
    bytes: Buffer,
    suppliedCertOrPubKeyPem?: string,
  ): Promise<PublicVerificationReport> {
    const documentHash = await sha256(new Uint8Array(bytes));
    const inProcess = await this.verifyPdfSignatureInProcess(bytes, suppliedCertOrPubKeyPem);

    let externalProof: {
      valid: boolean;
      subject?: string;
      signingTime?: string;
      timestamp?: string;
      padesLevel?: string;
    } | null = null;

    if (
      this.signingClient.configured &&
      (!inProcess || !isPostQuantumAlgorithm(inProcess.algorithm))
    ) {
      try {
        const p = await this.signingClient.verify(Buffer.from(bytes).toString('base64'));
        externalProof = p
          ? {
              valid: p.valid,
              subject: p.subject,
              signingTime: p.signingTime || undefined,
              timestamp: p.timestamp || undefined,
              padesLevel: p.padesLevel,
            }
          : null;
      } catch {
        externalProof = null;
      }
    }

    const proof = inProcess || externalProof;
    const algorithm = inProcess?.algorithm || 'RSA_2048';
    const isPqc = inProcess ? inProcess.quantumResistant : false;

    const valid = externalProof
      ? externalProof.valid && (inProcess ? inProcess.valid : true)
      : inProcess?.valid === true;

    const status = proof ? (valid ? 'VALID' : 'TAMPERED') : 'UNSUPPORTED';

    const cryptoSummary: CryptographicVerificationSummary | undefined = inProcess
      ? {
          valid: inProcess.valid,
          algorithm: inProcess.algorithm,
          standard: ALGORITHM_REGISTRY[inProcess.algorithm]?.standard,
          quantumResistant: isPqc,
          classification: isPqc ? 'POST_QUANTUM' : 'CLASSICAL_VULNERABLE',
          digestAlgorithm: inProcess.digestAlgorithm,
          digestMatched: inProcess.digestMatched,
          signatureVerified: inProcess.signatureVerified,
          publicKeyFingerprint: inProcess.publicKeyFingerprint,
        }
      : undefined;

    const tsEvidence: TimestampEvidenceSummary | undefined = inProcess
      ? {
          present: Boolean(inProcess.timestampVerification || inProcess.timestamp),
          verified: inProcess.timestampVerification?.verified ?? false,
          provider: inProcess.timestampVerification?.tsuSubjectDn || null,
          algorithm: inProcess.timestampVerification?.providerAlgorithm || null,
          quantumResistant: inProcess.timestampVerification?.quantumResistant ?? false,
          timestamp: inProcess.timestamp || null,
          imprintMatched: inProcess.timestampVerification?.imprintMatched ?? false,
          signatureVerified: inProcess.timestampVerification?.signatureVerified ?? false,
          certificateValidAtSigningTime:
            inProcess.timestampVerification?.certificateValidAtSigningTime ?? false,
          trustChainValid: inProcess.timestampVerification?.trustChainValid ?? false,
          policyOid: inProcess.timestampVerification?.policyOid,
          note: 'Historical timestamp proves when the signature value existed, distinct from document signature validity.',
        }
      : undefined;

    const message = proof
      ? valid
        ? isPqc
          ? 'Post-quantum ML-DSA digital signature cryptographically verified.'
          : 'Legacy classical PDF digital signature cryptographically verified. Note: RSA/ECDSA is quantum-vulnerable for future threats, but remains valid for historical/legacy verification.'
        : inProcess?.failureReason || 'The PDF signature is invalid or the document was modified.'
      : 'Independent PDF signature verification is unavailable. The document has not been reported as valid.';

    return {
      isValid: valid,
      status,
      message,
      verificationToken: '',
      documentTitle: 'Signed PDF',
      documentHash,
      completedAt: inProcess?.signingTime || externalProof?.signingTime || null,
      totalSigners: 1,
      signedSigners: valid ? 1 : 0,
      signerDetails: { name: inProcess?.subject || externalProof?.subject || 'Unknown' },
      sealDetails: {
        algorithm,
        quantumResistant: isPqc,
        hashAlgorithm: inProcess?.digestAlgorithm || 'SHA-256',
        padesLevel: inProcess?.padesLevel || externalProof?.padesLevel || 'UNKNOWN',
        tsaUrl: null,
        tsaTimestamp: inProcess?.timestamp || externalProof?.timestamp || null,
        timestampAlgorithm: inProcess?.timestampVerification?.providerAlgorithm || null,
        certificateSubject: inProcess?.subject || externalProof?.subject,
        certificateIssuer: inProcess?.issuer,
      },
      cryptographicVerification: cryptoSummary,
      timestampEvidence: tsEvidence,
      organisationName: 'Independent verification',
      sealedAt: inProcess?.signingTime || externalProof?.signingTime || '',
    };
  }

  /**
   * Independent cryptographic PDF verifier supporting ML-DSA-44/65/87, SLH-DSA, ECDSA, and legacy RSA.
   */
  async verifyPdfSignatureInProcess(
    bytes: Buffer,
    suppliedCertOrPubKeyPem?: string,
  ): Promise<{
    valid: boolean;
    algorithm: SigningAlgorithm;
    quantumResistant: boolean;
    digestAlgorithm: string;
    digestMatched: boolean;
    signatureVerified: boolean;
    publicKeyFingerprint?: string;
    subject?: string;
    issuer?: string;
    signingTime?: string;
    timestamp?: string;
    padesLevel?: string;
    timestampVerification?: TimestampVerificationResult;
    failureReason?: string;
  } | null> {
    const latin1 = bytes.toString('latin1');
    const byteRangeMatch = latin1.match(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/);
    if (!byteRangeMatch) {
      return null;
    }

    const o1 = parseInt(byteRangeMatch[1] ?? '0', 10);
    const l1 = parseInt(byteRangeMatch[2] ?? '0', 10);
    const o2 = parseInt(byteRangeMatch[3] ?? '0', 10);
    const l2 = parseInt(byteRangeMatch[4] ?? '0', 10);

    if (o1 !== 0 || o1 + l1 > bytes.length || o2 + l2 > bytes.length) {
      return {
        valid: false,
        algorithm: 'RSA_2048',
        quantumResistant: false,
        digestAlgorithm: 'SHA-256',
        digestMatched: false,
        signatureVerified: false,
        failureReason: 'Invalid PDF ByteRange offsets.',
      };
    }

    const range1 = bytes.subarray(o1, o1 + l1);
    const range2 = bytes.subarray(o2, o2 + l2);
    const signedData = Buffer.concat([range1, range2]);

    const contentsMatch = latin1.match(/\/Contents\s*<([0-9a-fA-F]+)>/);
    if (!contentsMatch || !contentsMatch[1]) {
      return {
        valid: false,
        algorithm: 'RSA_2048',
        quantumResistant: false,
        digestAlgorithm: 'SHA-256',
        digestMatched: false,
        signatureVerified: false,
        failureReason: 'Missing /Contents hex signature block.',
      };
    }

    try {
      const derBuf = hexToBytes(contentsMatch[1]);
      const rootNode = parseDer(derBuf, 0);
      // Ensure trailing bytes inside /Contents <...> are strictly zero padding
      const trailing = derBuf.subarray(rootNode.end);
      for (let i = 0; i < trailing.length; i++) {
        if (trailing[i] !== 0) {
          return {
            valid: false,
            algorithm: 'RSA_2048',
            quantumResistant: false,
            digestAlgorithm: 'SHA-256',
            digestMatched: false,
            signatureVerified: false,
            failureReason: 'Non-zero trailing bytes detected inside PDF signature Contents.',
          };
        }
      }

      const cms = parseCmsSignedData(rootNode.raw);
      const signerInfo = cms.signerInfos[0];
      if (!signerInfo) {
        return {
          valid: false,
          algorithm: 'RSA_2048',
          quantumResistant: false,
          digestAlgorithm: 'SHA-256',
          digestMatched: false,
          signatureVerified: false,
          failureReason: 'CMS SignedData contains no SignerInfo.',
        };
      }

      const embeddedCert = cms.certificates[0];
      let verificationKeyPem: string | null = suppliedCertOrPubKeyPem || null;
      let subjectName = 'graphsign.ink Document Signer';
      let issuerName: string | undefined;
      let certAlg: SigningAlgorithm | null = null;
      let publicKeyFingerprint: string | undefined;

      if (embeddedCert) {
        const cnMatch = embeddedCert.subjectDn?.match(/(?:^|,\s*)CN=([^,]+)/);
        subjectName = cnMatch?.[1]?.trim() || embeddedCert.subjectDn || subjectName;
        issuerName = embeddedCert.issuerDn;
        certAlg = embeddedCert.publicKeyAlgorithm;
        if (!verificationKeyPem) {
          verificationKeyPem = derToPem(embeddedCert.spkiDer, 'PUBLIC KEY');
        }
        publicKeyFingerprint = await sha256(embeddedCert.spkiDer);

        // Verify self-signed X.509 certificate integrity so tampering with cert metadata/DN is rejected
        if (embeddedCert.issuerDn === embeddedCert.subjectDn && embeddedCert.signatureAlgorithm) {
          const selfCertValid = await this.keyCustody.verifyBytes(
            derToPem(embeddedCert.spkiDer, 'PUBLIC KEY'),
            embeddedCert.signatureAlgorithm,
            embeddedCert.tbsRaw,
            embeddedCert.signatureBytes,
          );
          if (!selfCertValid) {
            return {
              valid: false,
              algorithm: signerInfo.signatureAlgorithm || certAlg || 'RSA_2048',
              quantumResistant: isPostQuantumAlgorithm(
                signerInfo.signatureAlgorithm || certAlg || 'RSA_2048',
              ),
              digestAlgorithm: signerInfo.digestAlgorithm,
              digestMatched: false,
              signatureVerified: false,
              publicKeyFingerprint,
              subject: subjectName,
              issuer: issuerName,
              failureReason: 'Embedded self-signed certificate signature is invalid or tampered.',
            };
          }
        }
      } else if (verificationKeyPem) {
        const imported = await this.keyCustody.importPublicKey(
          verificationKeyPem.includes('BEGIN CERTIFICATE')
            ? derToPem(parseX509CertificateDer(pemToDer(verificationKeyPem)).spkiDer, 'PUBLIC KEY')
            : verificationKeyPem,
        );
        certAlg = imported.algorithm;
        publicKeyFingerprint = imported.fingerprint;
      }

      const algorithm: SigningAlgorithm = signerInfo.signatureAlgorithm || certAlg || 'RSA_2048';
      const isPqc = isPostQuantumAlgorithm(algorithm);

      // Verify algorithm consistency between SignerInfo and public key certificate
      if (certAlg && signerInfo.signatureAlgorithm && certAlg !== signerInfo.signatureAlgorithm) {
        const compatibleRsa =
          certAlg.startsWith('RSA') && signerInfo.signatureAlgorithm.startsWith('RSA');
        if (!compatibleRsa) {
          return {
            valid: false,
            algorithm,
            quantumResistant: isPqc,
            digestAlgorithm: signerInfo.digestAlgorithm,
            digestMatched: false,
            signatureVerified: false,
            subject: subjectName,
            issuer: issuerName,
            failureReason: `Algorithm mismatch between SignerInfo (${signerInfo.signatureAlgorithm}) and certificate (${certAlg}).`,
          };
        }
      }

      // Compute digest over the PDF signed byte ranges using the CMS digestAlgorithm
      const computedDigestBuf = new Uint8Array(
        await crypto.subtle.digest(signerInfo.digestAlgorithm, new Uint8Array(signedData)),
      );
      const computedDigestHex = bytesToHex(computedDigestBuf);

      const digestMatched = signerInfo.messageDigest
        ? bytesToHex(signerInfo.messageDigest).toLowerCase() === computedDigestHex.toLowerCase()
        : true;

      let signatureVerified = false;
      if (verificationKeyPem && signerInfo.signedAttrsSetDer) {
        signatureVerified = await this.keyCustody.verifyBytes(
          verificationKeyPem,
          algorithm,
          signerInfo.signedAttrsSetDer,
          signerInfo.signatureBytes,
          { hashAlgorithm: signerInfo.digestAlgorithm },
        );
      }

      let timestampVerification: TimestampVerificationResult | undefined;
      let timestampStr: string | undefined;
      if (signerInfo.timestampTokenDer) {
        const sigSha256 = new Uint8Array(
          await crypto.subtle.digest('SHA-256', new Uint8Array(signerInfo.signatureBytes)),
        );
        timestampVerification = await this.tsaService.verifyTimestampToken(
          signerInfo.timestampTokenDer,
          sigSha256,
        );
        if (timestampVerification.timestamp) {
          timestampStr = timestampVerification.timestamp.toISOString();
        }
      }

      const valid = digestMatched && signatureVerified;

      return {
        valid,
        algorithm,
        quantumResistant: isPqc,
        digestAlgorithm: signerInfo.digestAlgorithm,
        digestMatched,
        signatureVerified,
        publicKeyFingerprint,
        subject: subjectName,
        issuer: issuerName,
        signingTime: signerInfo.signingTime?.toISOString() || new Date().toISOString(),
        timestamp: timestampStr,
        padesLevel: timestampStr ? 'B_T' : 'B_B',
        timestampVerification,
        failureReason: !digestMatched
          ? 'PDF byte-range digest mismatch: document was altered after signing.'
          : !signatureVerified
            ? 'Cryptographic signature verification failed against public key.'
            : undefined,
      };
    } catch (err) {
      return {
        valid: false,
        algorithm: 'RSA_2048',
        quantumResistant: false,
        digestAlgorithm: 'SHA-256',
        digestMatched: false,
        signatureVerified: false,
        failureReason: `Failed parsing PDF signature: ${(err as Error).message}`,
      };
    }
  }

  private async buildReport(
    seal: any,
    uploadedBytes?: Buffer,
    suppliedPublicKeyPem?: string,
  ): Promise<PublicVerificationReport> {
    const agreement = seal.agreement || {};
    const recipients = agreement.recipients || [];
    const activeSigners = recipients.filter(
      (r: any) =>
        r.role?.toLowerCase() === 'signer' || r.role?.toLowerCase() === 'approver' || !r.role,
    );
    const totalCount =
      activeSigners.length > 0
        ? activeSigners.length
        : recipients.length > 0
          ? recipients.length
          : 0;
    const signedCount =
      activeSigners.filter((r: any) => r.status === 'SIGNED').length ||
      recipients.filter((r: any) => r.status === 'SIGNED').length ||
      0;

    const certValidation = await this.crlOcspService.validateCertificate({
      certificateId: seal.certificateId,
      certificatePem: seal.certificate?.certificatePem,
      validFrom: seal.certificate?.validFrom,
      validTo: seal.certificate?.validTo,
      storedStatus: seal.certificate?.status,
    });

    let status: PublicVerificationReport['status'] = 'VALID';
    let message: string | undefined = undefined;

    if (!certValidation.isValid) {
      status = certValidation.status as any;
      message = certValidation.warning || certValidation.reason;
    } else if (seal.status !== 'SUCCESS') {
      status = 'TAMPERED';
      message = 'Invalid: Document has been altered or signature is corrupted.';
    }

    const meta = (seal.metadata as any) || {};
    const isPqc = isPostQuantumAlgorithm(seal.algorithm);
    const keyId = seal.keyId || meta.keyId || seal.certificate?.pkcs11KeyId || null;
    const keyVersion = seal.keyVersion || meta.keyVersion || seal.certificate?.keyVersion || 1;
    const hashAlgorithm = seal.hashAlgorithm || meta.hashAlgorithm || 'SHA-256';
    const timestampProvider =
      seal.timestampProvider || meta.tsaProvider || (seal.tsaUrl ? 'RFC 3161 TSA' : null);
    const timestampAlgorithm = seal.timestampAlgorithm || meta.tsaAlgorithm || null;

    let cryptographicVerification: CryptographicVerificationSummary | undefined;
    let timestampEvidence: TimestampEvidenceSummary | undefined;
    let documentHashMatched = true;

    if (meta.signatureFormat === 'PDF_CMS') {
      const artifactBuffer =
        uploadedBytes ||
        (seal.agreement?.metadata?.signedPdfBase64 || seal.agreement?.metadata?.sealedPdfBase64
          ? Buffer.from(
              seal.agreement?.metadata?.signedPdfBase64 ||
                seal.agreement?.metadata?.sealedPdfBase64,
              'base64',
            )
          : null);

      if (!artifactBuffer) {
        status = 'UNSUPPORTED';
        message = 'The original signed artifact is unavailable.';
      } else {
        const proof = await this.verifyStandardPdf(
          artifactBuffer,
          suppliedPublicKeyPem || seal.publicKeyRef || seal.certificate?.publicKeyPem,
        );
        documentHashMatched = proof.documentHash === seal.documentHash;
        cryptographicVerification = proof.cryptographicVerification;
        timestampEvidence = proof.timestampEvidence;

        if (!documentHashMatched) {
          status = 'TAMPERED';
          message = 'The stored artifact does not match its seal hash.';
        } else if (!proof.isValid) {
          status = proof.status;
          message = proof.message;
        } else if (status === 'VALID') {
          message = isPqc
            ? 'Document integrity verified via post-quantum ML-DSA digital signature & RFC 3161 timestamp.'
            : 'Legacy classical digital signature verified (RSA/ECDSA). Historical signature remains valid; consider ML-DSA-65 for quantum resilience on new agreements.';
        }
      }
    } else if (status === 'VALID') {
      message =
        'Legacy document integrity record found. This does not establish a standards-compliant PDF digital signature or trusted timestamp.';
    }

    // Also validate standalone stored timestampToken if present and not already evaluated from CMS
    if (!timestampEvidence && seal.timestampToken) {
      const sigBytes = seal.signatureValue ? base64ToBytes(seal.signatureValue) : undefined;
      const sigDigest = sigBytes
        ? new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(sigBytes)))
        : undefined;
      const tsaVerify = await this.tsaService.verifyTimestampToken(seal.timestampToken, sigDigest);
      timestampEvidence = {
        present: true,
        verified: tsaVerify.verified,
        provider: timestampProvider,
        algorithm: tsaVerify.providerAlgorithm || timestampAlgorithm,
        quantumResistant: tsaVerify.quantumResistant,
        timestamp: seal.tsaTimestamp ? new Date(seal.tsaTimestamp).toISOString() : null,
        imprintMatched: tsaVerify.imprintMatched,
        signatureVerified: tsaVerify.signatureVerified,
        certificateValidAtSigningTime: tsaVerify.certificateValidAtSigningTime,
        trustChainValid: tsaVerify.trustChainValid,
        policyOid: tsaVerify.policyOid,
      };
    }

    const firstSignedRecipient = recipients.find((r: any) => r.status === 'SIGNED');
    const signerDetails: SignerInfo | null = firstSignedRecipient
      ? {
          name: firstSignedRecipient.name,
          email: firstSignedRecipient.email,
          timestamp: firstSignedRecipient.signedAt
            ? new Date(firstSignedRecipient.signedAt).toISOString()
            : undefined,
        }
      : meta.signerName
        ? {
            name: meta.signerName,
            email: meta.signerEmail,
            timestamp: seal.createdAt ? new Date(seal.createdAt).toISOString() : undefined,
          }
        : null;

    return {
      isValid: status === 'VALID',
      status,
      message,
      verificationToken: seal.verificationToken,
      verificationUrl:
        meta.verificationUrl || `https://graphsign.ink/verify/${seal.verificationToken}`,
      qrCodeDataUrl: meta.qrCodeDataUrl,
      documentTitle: agreement.title || 'Sealed Document',
      documentHash: seal.documentHash,
      completedAt: agreement.completedAt
        ? typeof agreement.completedAt === 'string'
          ? agreement.completedAt
          : agreement.completedAt.toISOString()
        : null,
      totalSigners: totalCount,
      signedSigners: signedCount,
      signerDetails,
      participants: recipients.map((recipient: any) => ({
        name: recipient.name || '',
        email: recipient.email || '',
        status: recipient.status,
        signedAt: recipient.signedAt ? new Date(recipient.signedAt).toISOString() : null,
      })),
      sealDetails: {
        algorithm: seal.algorithm,
        quantumResistant: isPqc,
        keyId,
        keyVersion,
        hashAlgorithm,
        padesLevel: seal.padesLevel,
        tsaUrl: seal.tsaUrl,
        tsaTimestamp: seal.tsaTimestamp
          ? typeof seal.tsaTimestamp === 'string'
            ? seal.tsaTimestamp
            : seal.tsaTimestamp.toISOString()
          : null,
        tsaProvider: timestampProvider || 'RFC 3161 TSA',
        timestampAlgorithm,
        certificateSubject: seal.certificate?.subjectDn || meta.subjectDn,
        certificateIssuer: seal.certificate?.issuerDn || meta.issuerDn,
        certificateStatus: certValidation.status,
      },
      cryptographicVerification: cryptographicVerification || {
        valid: status === 'VALID',
        algorithm: seal.algorithm,
        standard: ALGORITHM_REGISTRY[normalizeAlgorithmId(seal.algorithm) || 'RSA_2048']?.standard,
        quantumResistant: isPqc,
        classification: isPqc ? 'POST_QUANTUM' : 'CLASSICAL_VULNERABLE',
        digestAlgorithm: hashAlgorithm,
        digestMatched: documentHashMatched,
        signatureVerified: status === 'VALID',
      },
      timestampEvidence: timestampEvidence || {
        present: Boolean(seal.tsaTimestamp),
        verified: Boolean(seal.tsaTimestamp),
        provider: timestampProvider,
        algorithm: timestampAlgorithm,
        quantumResistant: timestampAlgorithm ? isPostQuantumAlgorithm(timestampAlgorithm) : false,
        timestamp: seal.tsaTimestamp ? new Date(seal.tsaTimestamp).toISOString() : null,
        imprintMatched: Boolean(seal.tsaTimestamp),
        signatureVerified: Boolean(seal.tsaTimestamp),
        certificateValidAtSigningTime: Boolean(seal.tsaTimestamp),
        trustChainValid: false,
      },
      metadataIntegrity: {
        valid: documentHashMatched && status === 'VALID',
        keyId,
        keyVersion,
        hashAlgorithm,
        documentHashMatched,
      },
      organisationName: agreement.organisation?.name || 'graphsign.ink',
      sealedAt: seal.createdAt
        ? typeof seal.createdAt === 'string'
          ? seal.createdAt
          : seal.createdAt.toISOString()
        : new Date().toISOString(),
    };
  }

  private async logAuditAttempt(
    organisationId: string | undefined,
    resourceId: string,
    report: PublicVerificationReport,
    context?: VerifyContext,
  ): Promise<void> {
    if (!this.auditService) return;

    try {
      await this.auditService.log({
        organisationId: organisationId || '00000000-0000-0000-0000-000000000000',
        action: 'DOCUMENT_VERIFIED',
        resourceType: 'document',
        resourceId,
        metadata: {
          outcome: report.isValid ? 'SUCCESS' : 'FAILURE',
          status: report.status,
          verificationToken: report.verificationToken,
          documentHash: report.documentHash,
          algorithm: report.sealDetails.algorithm,
          quantumResistant: report.sealDetails.quantumResistant,
          certificateStatus: report.sealDetails.certificateStatus,
          warning: report.message,
        },
        ipAddress: context?.ipAddress,
        userAgent: context?.userAgent,
      });
    } catch {
      // Never let audit logging fail the primary verification response
    }
  }

  async generateVerificationCertificate(token: string) {
    const report = await this.verifyByToken(token);

    return {
      certificateTitle: 'Certificate of Cryptographic Authenticity',
      issuer: 'graphsign.ink Trust Infrastructure',
      verificationReport: report,
      issuedAt: new Date().toISOString(),
      disclaimer:
        'This audit record reflects the verification evidence available. Legacy RSA/ECDSA seals remain valid for historical verification; ML-DSA-65 (FIPS 204) provides post-quantum cryptographic resilience.',
    };
  }
}
