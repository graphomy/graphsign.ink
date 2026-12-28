import { SigningClient } from './signing-client.js';
import type { PrismaClient } from '@graphsign/db';
import { generateId, sha256 } from '../utils/crypto.js';
import { KeyCustodyService, KeyAlgorithm } from './key-custody-service.js';
import { AuditService } from './audit-service.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';
import {
  buildX509TbsCertificate,
  derToPem,
  finalizeX509Certificate,
  hexToBytes,
  pemToDer,
} from '../crypto/asn1.js';
import { isPostQuantumAlgorithm, normalizeAlgorithmId } from '../crypto/oids.js';

export interface GenerateSelfSignedInput {
  name: string;
  commonName?: string;
  organization?: string;
  organizationUnit?: string;
  algorithm?: KeyAlgorithm;
  validityDays?: number;
  country?: string;
  state?: string;
  locality?: string;
  email?: string;
  tsaUrl?: string;
  padesLevel?: string;
  setAsDefault?: boolean;
}

export interface UploadByoCertificateInput {
  name: string;
  certificatePem: string;
  privateKeyPem?: string;
  chainPem?: string;
  algorithm?: KeyAlgorithm;
  tsaUrl?: string;
  setAsDefault?: boolean;
}

/** Strips sensitive custody fields before returning certificate records to callers/APIs. */
export function sanitizeCertificateRecord<T extends Record<string, any>>(
  cert: T,
): Omit<T, 'encryptedPrivateKey'> {
  if (!cert) return cert;
  const { encryptedPrivateKey: _omitted, ...safe } = cert;
  return safe;
}

export class CertificateService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly keyCustodyService: KeyCustodyService,
    private readonly auditService: AuditService,
    private readonly signingClient = new SigningClient(),
    private readonly masterKey?: string,
  ) {}

  /** Finds a tenant certificate or provisions a durable default (sanitized for API callers). */
  async getOrCreateDefaultCertificate(
    organisationId: string,
    userId: string,
    preferredAlgorithm?: KeyAlgorithm,
  ) {
    const cert = await this.getOrCreateDefaultCertificateForCustody(
      organisationId,
      userId,
      preferredAlgorithm,
    );
    return sanitizeCertificateRecord(cert);
  }

  /**
   * Internal custody helper returning the unsanitized certificate record (including encryptedPrivateKey)
   * exclusively for server-side PDF/CMS sealing. Never expose its return value directly to API routes.
   */
  async getOrCreateDefaultCertificateForCustody(
    organisationId: string,
    userId: string,
    preferredAlgorithm?: KeyAlgorithm,
  ) {
    const now = new Date();
    const defaultCertificate = await this.prisma.signingCertificate.findFirst({
      where: { organisationId, isDefault: true, deletedAt: null },
    });
    if (defaultCertificate) {
      const normalizedDesired = preferredAlgorithm
        ? normalizeAlgorithmId(preferredAlgorithm)
        : null;
      const matchesDesired =
        !normalizedDesired ||
        normalizeAlgorithmId(defaultCertificate.algorithm) === normalizedDesired;

      if (defaultCertificate.validTo && defaultCertificate.validTo <= now) {
        if (defaultCertificate.status === 'ACTIVE') {
          await this.prisma.signingCertificate.update({
            where: { id: defaultCertificate.id },
            data: { status: 'EXPIRED' },
          });
        }
      } else if (defaultCertificate.status === 'ACTIVE' && matchesDesired) {
        return defaultCertificate;
      }
    }

    const activeWhere: Record<string, any> = {
      organisationId,
      deletedAt: null,
      status: 'ACTIVE',
      validTo: { gt: now },
    };
    if (preferredAlgorithm) {
      activeWhere.algorithm = preferredAlgorithm;
    }

    const certificate = await this.prisma.signingCertificate.findFirst({
      where: activeWhere,
      orderBy: { createdAt: 'desc' },
    });
    if (certificate) {
      if (!preferredAlgorithm) {
        await this.prisma.signingCertificate.update({
          where: { id: certificate.id },
          data: { isDefault: true },
        });
        return { ...certificate, isDefault: true };
      }
      return certificate;
    }

    let algorithmToCreate: KeyAlgorithm = preferredAlgorithm || 'ML_DSA_65';
    if (!preferredAlgorithm && (this.prisma as any).organisation?.findUnique) {
      const orgPref = await this.prisma.organisation.findUnique({
        where: { id: organisationId },
        select: { preferredSigningAlgorithm: true } as any,
      });
      const resolved = (orgPref as any)?.preferredSigningAlgorithm
        ? normalizeAlgorithmId((orgPref as any).preferredSigningAlgorithm)
        : null;
      if (resolved) algorithmToCreate = resolved;
    }

    return (
      await this.generateSelfSignedInternal(organisationId, userId, {
        name: isPostQuantumAlgorithm(algorithmToCreate)
          ? `Default ${algorithmToCreate.replace(/_/g, '-')} PQC Certificate`
          : 'Default Signing Certificate',
        algorithm: algorithmToCreate,
        validityDays: 730,
        setAsDefault: !preferredAlgorithm,
      })
    ).certificate;
  }

  /**
   * Generates a new self-signed X.509 / PQC certificate for an organisation (FR-012.002).
   */
  async generateSelfSigned(
    organisationId: string,
    userId: string,
    input: GenerateSelfSignedInput,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const { certificate } = await this.generateSelfSignedInternal(
      organisationId,
      userId,
      input,
      ipAddress,
      userAgent,
    );
    // Custody never exports private keys into API responses.
    return { certificate: sanitizeCertificateRecord(certificate) };
  }

  /**
   * Internal custody helper returning the unsanitized created certificate record.
   */
  async generateSelfSignedInternal(
    organisationId: string,
    userId: string,
    input: GenerateSelfSignedInput,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const org = await this.prisma.organisation.findUnique({
      where: { id: organisationId },
      select: { id: true, name: true },
    });
    if (!org) throw new NotFoundError('Organisation not found.');
    const id = generateId();

    let algorithm: KeyAlgorithm =
      normalizeAlgorithmId(input.algorithm || 'ML_DSA_65') || 'ML_DSA_65';
    let certificatePem: string;
    let publicKeyPem: string | null = null;
    let encryptedPrivateKey: string | null = null;
    let keyStorageMode = 'ENVELOPE_AES_GCM';
    let serialNumber: string;
    let subjectDn: string;
    let issuerDn: string;
    let validFrom: Date;
    let validTo: Date;
    let pkcs11KeyId = id;
    const keyVersion = 1;
    const padesLevel = input.padesLevel || 'B_T';

    const useExternalSigningService =
      this.signingClient.configured && !isPostQuantumAlgorithm(algorithm);

    if (useExternalSigningService) {
      const material = await this.signingClient.certificate({
        organisationId,
        certificateId: id,
        selfSigned: true,
        algorithm: input.algorithm,
        commonName: input.commonName || input.name,
        validityDays: input.validityDays,
        organization: input.organization || org.name,
        organizationUnit: input.organizationUnit,
        country: input.country,
        state: input.state,
        locality: input.locality,
        email: input.email,
      });
      algorithm = (normalizeAlgorithmId(material.algorithm) || material.algorithm) as KeyAlgorithm;
      certificatePem = material.certificatePem;
      serialNumber = material.serialNumber;
      subjectDn = material.subjectDn;
      issuerDn = material.issuerDn;
      validFrom = new Date(material.validFrom);
      validTo = new Date(material.validTo);
      keyStorageMode = 'EXTERNAL_HSM';
    } else {
      const validityDays = input.validityDays || 365;
      const keyPair = await this.keyCustodyService.generateKeyPair(algorithm, { keyVersion });
      pkcs11KeyId = keyPair.keyId;
      publicKeyPem = keyPair.publicKeyPem;
      encryptedPrivateKey = await this.keyCustodyService.encryptPrivateKeyForStorage(
        keyPair.privateKeyPem,
        {
          organisationId,
          keyId: keyPair.keyId,
          algorithm,
          keyVersion,
        },
        this.masterKey,
      );

      validFrom = new Date();
      validTo = new Date(validFrom.getTime() + validityDays * 24 * 60 * 60 * 1000);
      serialNumber = `0x${generateId().replace(/-/g, '').substring(0, 16)}`;

      const cn = input.commonName?.trim() || input.name?.trim() || `${org.name} Document Signing`;
      const orgName = input.organization?.trim() || org.name;
      const country = input.country?.trim() || 'US';

      const dnParts: string[] = [];
      dnParts.push(`C=${country}`);
      if (input.state?.trim()) dnParts.push(`ST=${input.state.trim()}`);
      if (input.locality?.trim()) dnParts.push(`L=${input.locality.trim()}`);
      if (orgName) dnParts.push(`O=${orgName}`);
      if (input.organizationUnit?.trim()) dnParts.push(`OU=${input.organizationUnit.trim()}`);
      dnParts.push(`CN=${cn}`);
      if (input.email?.trim()) dnParts.push(`EMAIL=${input.email.trim()}`);

      subjectDn = dnParts.join(', ');
      issuerDn = subjectDn;

      const serialHex = serialNumber.replace(/^0x/i, '');
      const tbsDer = buildX509TbsCertificate({
        serialNumberBytes: hexToBytes(serialHex.length % 2 === 0 ? serialHex : `0${serialHex}`),
        signatureAlgorithm: algorithm,
        subject: {
          commonName: cn,
          organization: orgName,
          organizationUnit: input.organizationUnit?.trim() || undefined,
          locality: input.locality?.trim() || undefined,
          state: input.state?.trim() || undefined,
          country,
          email: input.email?.trim() || undefined,
        },
        validFrom,
        validTo,
        spkiDer: pemToDer(keyPair.publicKeyPem),
        isCa: true,
      });

      const certSig = await this.keyCustodyService.signBytes(
        algorithm,
        keyPair.privateKeyPem,
        tbsDer,
      );
      const certDer = finalizeX509Certificate(tbsDer, algorithm, certSig);
      certificatePem = derToPem(certDer, 'CERTIFICATE');
    }

    const activeDefault = await this.prisma.signingCertificate.findFirst({
      where: { organisationId, isDefault: true, deletedAt: null, status: 'ACTIVE' },
    });
    const isDefault = input.setAsDefault ? true : !activeDefault;
    if (isDefault && activeDefault) {
      await this.prisma.signingCertificate.updateMany({
        where: { organisationId, isDefault: true },
        data: { isDefault: false },
      });
    }

    const keyFingerprint = await sha256(certificatePem);

    const createData: Record<string, any> = {
      id,
      organisationId,
      name: input.name.trim(),
      type: 'SELF_SIGNED',
      algorithm,
      keyVersion,
      certificatePem,
      chainPem: null,
      publicKeyPem,
      encryptedPrivateKey,
      keyStorageMode,
      pkcs11KeyId,
      keyFingerprint,
      serialNumber,
      subjectDn,
      issuerDn,
      validFrom,
      validTo,
      isDefault,
      status: 'ACTIVE',
      tsaUrl: input.tsaUrl || null,
      padesLevel,
      createdBy: userId,
    };

    const certificate = await this.prisma.signingCertificate.create({
      data: createData as any,
    });

    if ((this.prisma as any).signingKeyVersion?.create && publicKeyPem) {
      await (this.prisma as any).signingKeyVersion.create({
        data: {
          id: generateId(),
          organisationId,
          certificateId: certificate.id,
          keyId: pkcs11KeyId,
          algorithm,
          keyVersion,
          publicKeyPem,
          keyFingerprint,
          encryptedPrivateKey,
          keyStorageMode,
          status: 'ACTIVE',
        },
      });
    }

    await this.auditService.log({
      organisationId,
      userId,
      action: 'CERTIFICATE_GENERATED',
      resourceType: 'signing_certificate',
      resourceId: id,
      ipAddress,
      userAgent,
      metadata: {
        certificateId: id,
        name: certificate.name,
        type: 'SELF_SIGNED',
        algorithm,
        keyVersion,
        keyId: pkcs11KeyId,
        fingerprint: certificate.keyFingerprint,
      },
    });

    return { certificate };
  }

  /**
   * Rotates the signing key pair on an existing certificate while retaining old key versions for verification.
   */
  async rotateCertificateKey(
    organisationId: string,
    userId: string,
    certificateId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const cert = await this.prisma.signingCertificate.findFirst({
      where: { id: certificateId, organisationId, deletedAt: null },
    });
    if (!cert) throw new NotFoundError('Certificate not found.');

    const algorithm = normalizeAlgorithmId(cert.algorithm) || 'ML_DSA_65';
    const nextVersion = ((cert as any).keyVersion || 1) + 1;
    const keyPair = await this.keyCustodyService.generateKeyPair(algorithm, {
      keyVersion: nextVersion,
    });

    const encryptedPrivateKey = await this.keyCustodyService.encryptPrivateKeyForStorage(
      keyPair.privateKeyPem,
      {
        organisationId,
        keyId: keyPair.keyId,
        algorithm,
        keyVersion: nextVersion,
      },
      this.masterKey,
    );

    const validFrom = new Date();
    const validTo = new Date(validFrom.getTime() + 730 * 24 * 60 * 60 * 1000);
    const serialNumber = `0x${generateId().replace(/-/g, '').substring(0, 16)}`;
    const serialHex = serialNumber.replace(/^0x/i, '');

    const tbsDer = buildX509TbsCertificate({
      serialNumberBytes: hexToBytes(serialHex.length % 2 === 0 ? serialHex : `0${serialHex}`),
      signatureAlgorithm: algorithm,
      subject: { commonName: cert.name },
      validFrom,
      validTo,
      spkiDer: pemToDer(keyPair.publicKeyPem),
      isCa: true,
    });
    const certSig = await this.keyCustodyService.signBytes(
      algorithm,
      keyPair.privateKeyPem,
      tbsDer,
    );
    const certificatePem = derToPem(
      finalizeX509Certificate(tbsDer, algorithm, certSig),
      'CERTIFICATE',
    );
    const keyFingerprint = await sha256(certificatePem);

    if ((this.prisma as any).signingKeyVersion?.updateMany) {
      await (this.prisma as any).signingKeyVersion.updateMany({
        where: { certificateId: cert.id, status: 'ACTIVE' },
        data: { status: 'RETIRED' },
      });
    }

    const updated = await this.prisma.signingCertificate.update({
      where: { id: cert.id },
      data: {
        keyVersion: nextVersion,
        pkcs11KeyId: keyPair.keyId,
        publicKeyPem: keyPair.publicKeyPem,
        encryptedPrivateKey,
        certificatePem,
        keyFingerprint,
        serialNumber,
        validFrom,
        validTo,
        keyStorageMode: 'ENVELOPE_AES_GCM',
      } as any,
    });

    if ((this.prisma as any).signingKeyVersion?.create) {
      await (this.prisma as any).signingKeyVersion.create({
        data: {
          id: generateId(),
          organisationId,
          certificateId: cert.id,
          keyId: keyPair.keyId,
          algorithm,
          keyVersion: nextVersion,
          publicKeyPem: keyPair.publicKeyPem,
          keyFingerprint,
          encryptedPrivateKey,
          keyStorageMode: 'ENVELOPE_AES_GCM',
          status: 'ACTIVE',
        },
      });
    }

    await this.auditService.log({
      organisationId,
      userId,
      action: 'CERTIFICATE_KEY_ROTATED',
      resourceType: 'signing_certificate',
      resourceId: cert.id,
      metadata: {
        certificateId: cert.id,
        algorithm,
        keyVersion: nextVersion,
        keyId: keyPair.keyId,
      },
      ipAddress,
      userAgent,
    });

    return sanitizeCertificateRecord(updated);
  }

  /**
   * Imports a Bring Your Own (BYO) certificate for an organisation (FR-012.001).
   */
  async uploadByoCertificate(
    organisationId: string,
    userId: string,
    input: UploadByoCertificateInput,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const id = generateId();
    const normalizedInputAlg = input.algorithm ? normalizeAlgorithmId(input.algorithm) : null;
    const isPqc = normalizedInputAlg ? isPostQuantumAlgorithm(normalizedInputAlg) : false;

    let algorithm: string = normalizedInputAlg || 'RSA_2048';
    let certificatePem = input.certificatePem;
    let serialNumber = `0x${generateId().replace(/-/g, '').substring(0, 16)}`;
    let subjectDn = `CN=${input.name.trim()}`;
    let issuerDn = subjectDn;
    let validFrom = new Date();
    let validTo = new Date(validFrom.getTime() + 365 * 24 * 60 * 60 * 1000);
    let publicKeyPem: string | null = null;
    let encryptedPrivateKey: string | null = null;
    let keyStorageMode = 'EXTERNAL_HSM';

    if (this.signingClient.configured && !isPqc) {
      const material = await this.signingClient.certificate({
        organisationId,
        certificateId: id,
        selfSigned: false,
        privateKeyPem: input.privateKeyPem,
        certificatePem: input.certificatePem,
        chainPem: input.chainPem,
      });
      algorithm = material.algorithm;
      certificatePem = material.certificatePem;
      serialNumber = material.serialNumber;
      subjectDn = material.subjectDn;
      issuerDn = material.issuerDn;
      validFrom = new Date(material.validFrom);
      validTo = new Date(material.validTo);
    } else if (input.privateKeyPem) {
      encryptedPrivateKey = await this.keyCustodyService.encryptPrivateKeyForStorage(
        input.privateKeyPem,
        {
          organisationId,
          keyId: id,
          algorithm,
          keyVersion: 1,
        },
        this.masterKey,
      );
      keyStorageMode = 'ENVELOPE_AES_GCM';
    }

    const detectedAlg = this.keyCustodyService.identifyAlgorithm(certificatePem);
    if (detectedAlg) {
      algorithm = detectedAlg;
    }

    const activeDefault = await this.prisma.signingCertificate.findFirst({
      where: { organisationId, isDefault: true, deletedAt: null, status: 'ACTIVE' },
    });
    const isDefault = input.setAsDefault ? true : !activeDefault;
    if (isDefault && activeDefault) {
      await this.prisma.signingCertificate.updateMany({
        where: { organisationId, isDefault: true },
        data: { isDefault: false },
      });
    }

    const cert = await this.prisma.signingCertificate.create({
      data: {
        id,
        organisationId,
        name: input.name.trim(),
        type: 'BYO',
        algorithm,
        keyVersion: 1,
        certificatePem,
        chainPem: input.chainPem || null,
        publicKeyPem,
        encryptedPrivateKey,
        keyStorageMode,
        pkcs11KeyId: id,
        keyFingerprint: await sha256(certificatePem),
        serialNumber,
        subjectDn,
        issuerDn,
        validFrom,
        validTo,
        isDefault,
        status: 'ACTIVE',
        padesLevel: input.tsaUrl ? 'B_T' : 'B_B',
        tsaUrl: input.tsaUrl || null,
        createdBy: userId,
      } as any,
    });
    await this.auditService.log({
      organisationId,
      userId,
      action: 'CERTIFICATE_UPLOADED',
      resourceType: 'signing_certificate',
      resourceId: id,
      metadata: {
        certificateId: id,
        name: cert.name,
        type: 'BYO',
        algorithm,
        fingerprint: cert.keyFingerprint,
      },
      ipAddress,
      userAgent,
    });
    return sanitizeCertificateRecord(cert);
  }

  /**
   * Lists all certificates belonging to an organisation.
   */
  async listCertificates(organisationId: string) {
    const now = new Date();
    await this.prisma.signingCertificate.updateMany({
      where: {
        organisationId,
        status: 'ACTIVE',
        validTo: { lte: now },
      },
      data: { status: 'EXPIRED' },
    });
    const certs = await this.prisma.signingCertificate.findMany({
      where: { organisationId, deletedAt: null },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    return certs.map((c) => sanitizeCertificateRecord(c));
  }

  /**
   * Retrieves a single certificate by ID with tenant isolation.
   */
  async getCertificate(organisationId: string, certificateId: string) {
    const cert = await this.prisma.signingCertificate.findFirst({
      where: { id: certificateId, organisationId, deletedAt: null },
    });

    if (!cert) {
      throw new NotFoundError('Certificate not found.');
    }

    return sanitizeCertificateRecord(cert);
  }

  /**
   * Sets a certificate as the default signing certificate for the organisation.
   */
  async setDefaultCertificate(
    organisationId: string,
    userId: string,
    certificateId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const cert = await this.prisma.signingCertificate.findFirst({
      where: { id: certificateId, organisationId, deletedAt: null },
    });

    if (!cert) {
      throw new NotFoundError('Certificate not found.');
    }

    if (cert.status !== 'ACTIVE' || (cert.validTo && cert.validTo <= new Date())) {
      throw new ValidationError(
        'Cannot set an inactive, expired, or revoked certificate as the default.',
      );
    }

    // Unset current default
    await this.prisma.signingCertificate.updateMany({
      where: { organisationId, isDefault: true },
      data: { isDefault: false },
    });

    // Set new default
    const updated = await this.prisma.signingCertificate.update({
      where: { id: certificateId },
      data: { isDefault: true },
    });

    await this.auditService.log({
      organisationId,
      userId,
      action: 'CERTIFICATE_SET_DEFAULT',
      resourceType: 'signing_certificate',
      resourceId: cert.id,
      metadata: { certificateId, name: cert.name },
      ipAddress,
      userAgent,
    });

    return sanitizeCertificateRecord(updated);
  }

  /**
   * Soft-deletes / revokes a certificate.
   */
  async deleteCertificate(
    organisationId: string,
    userId: string,
    certificateId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const cert = await this.prisma.signingCertificate.findFirst({
      where: { id: certificateId, organisationId, deletedAt: null },
    });

    if (!cert) {
      throw new NotFoundError('Certificate not found.');
    }

    await this.prisma.signingCertificate.update({
      where: { id: certificateId },
      data: {
        deletedAt: new Date(),
        status: 'REVOKED',
        isDefault: false,
      },
    });

    if ((this.prisma as any).signingKeyVersion?.updateMany) {
      await (this.prisma as any).signingKeyVersion.updateMany({
        where: { certificateId },
        data: { status: 'REVOKED' },
      });
    }

    // If the revoked certificate was the default, automatically promote the most recently created remaining active certificate
    if (cert.isDefault) {
      const nextActive = await this.prisma.signingCertificate.findFirst({
        where: {
          organisationId,
          id: { not: certificateId },
          deletedAt: null,
          status: 'ACTIVE',
        },
        orderBy: { createdAt: 'desc' },
      });
      if (nextActive) {
        await this.prisma.signingCertificate.update({
          where: { id: nextActive.id },
          data: { isDefault: true },
        });
      }
    }

    await this.auditService.log({
      organisationId,
      userId,
      action: 'CERTIFICATE_REVOKED',
      resourceType: 'signing_certificate',
      resourceId: cert.id,
      metadata: { certificateId, name: cert.name },
      ipAddress,
      userAgent,
    });

    return { success: true };
  }
}
