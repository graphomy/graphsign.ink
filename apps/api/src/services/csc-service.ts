import { SigningClient } from './signing-client.js';
import type { PrismaClient } from '@graphsign/db';
import { KeyCustodyService, type KeyAlgorithm } from './key-custody-service.js';
import { TsaService } from './tsa-service.js';
import { generateToken } from '../utils/crypto.js';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../utils/errors.js';
import {
  ALGORITHM_REGISTRY,
  isPostQuantumAlgorithm,
  normalizeAlgorithmId,
} from '../crypto/oids.js';

export interface CscInfoResponse {
  specs: string;
  name: string;
  logo?: string;
  region: string;
  lang: string;
  authType: string[];
  oauth2?: string;
  methods: string[];
  algorithms: string[];
}

export interface CscCredentialsListInput {
  userID?: string;
  maxResults?: number;
  pageToken?: string;
}

export interface CscCredentialsInfoInput {
  credentialID: string;
  certificates?: 'none' | 'single' | 'chain';
  certInfo?: boolean;
  authInfo?: boolean;
}

export interface CscAuthorizeInput {
  credentialID: string;
  numSignatures?: number;
  hashes?: string[];
  PIN?: string;
  OTP?: string;
}

export interface CscSignHashInput {
  credentialID: string;
  SAD?: string;
  hash: string[];
  hashAlgo?: string;
  signAlgo?: string;
}

export interface CscTimestampInput {
  hash: string;
  hashAlgo?: string;
  pqcPreferred?: boolean;
}

/**
 * Cloud Signature Consortium (CSC) v2.2 API Specification Implementation.
 * Supports classical RSA/ECDSA and NIST FIPS 204 ML-DSA / FIPS 205 SLH-DSA algorithms.
 */
export class CscService {
  private static readonly sadStore = new Map<
    string,
    { credentialId: string; organisationId: string; expiresAt: number }
  >();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly keyCustodyService: KeyCustodyService,
    private readonly tsaService: TsaService,
    private readonly signingClient = new SigningClient(),
    private readonly masterKey?: string,
  ) {}

  async getInfo(): Promise<CscInfoResponse> {
    return {
      specs: '2.2.0.0',
      name: 'graphsign.ink Remote Signature Service',
      region: 'GLOBAL',
      lang: 'en-US',
      authType: ['basic', 'bearer'],
      methods: [
        'info',
        'credentials/list',
        'credentials/info',
        'credentials/authorize',
        'signatures/signHash',
        'signatures/timestamp',
      ],
      algorithms: [
        ALGORITHM_REGISTRY.ML_DSA_65.oid,
        ALGORITHM_REGISTRY.ML_DSA_44.oid,
        ALGORITHM_REGISTRY.ML_DSA_87.oid,
        ALGORITHM_REGISTRY.SLH_DSA_SHA2_256F.oid,
        ALGORITHM_REGISTRY.RSA_2048.oid,
        ALGORITHM_REGISTRY.ECDSA_P256.oid,
        ALGORITHM_REGISTRY.ECDSA_P384.oid,
      ],
    };
  }

  async listCredentials(organisationId: string, input: CscCredentialsListInput = {}) {
    const certs = await this.prisma.signingCertificate.findMany({
      where: {
        organisationId,
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        algorithm: true,
        keyFingerprint: true,
        isDefault: true,
      },
      take: input.maxResults || 50,
    });

    return {
      credentialIDs: certs.map((c) => c.id),
      authMode: 'explicit',
    };
  }

  async getCredentialInfo(organisationId: string, input: CscCredentialsInfoInput) {
    const cert = await this.prisma.signingCertificate.findFirst({
      where: {
        id: input.credentialID,
        organisationId,
        deletedAt: null,
      },
    });

    if (!cert) {
      throw new NotFoundError(`Credential ${input.credentialID} not found.`);
    }

    const certChain = [cert.certificatePem];
    if (cert.chainPem && input.certificates === 'chain') {
      certChain.push(cert.chainPem);
    }

    const normalized = normalizeAlgorithmId(cert.algorithm) || 'RSA_2048';
    const desc = ALGORITHM_REGISTRY[normalized];

    return {
      description: cert.name,
      key: {
        status: cert.status.toLowerCase(),
        algo: [desc.oid],
        len:
          normalized === 'RSA_4096'
            ? 4096
            : normalized === 'RSA_2048'
              ? 2048
              : desc.expectedPublicKeyBytes
                ? desc.expectedPublicKeyBytes * 8
                : 256,
        version: (cert as any).keyVersion || 1,
      },
      cert: {
        status: cert.status.toLowerCase(),
        certificates: certChain,
        issuerDN: cert.issuerDn,
        subjectDN: cert.subjectDn,
        validFrom: cert.validFrom.toISOString(),
        validTo: cert.validTo.toISOString(),
      },
      auth: {
        mode: 'explicit',
      },
      multisign: 100,
      padesLevel: cert.padesLevel,
    };
  }

  async authorizeCredential(organisationId: string, input: CscAuthorizeInput) {
    const cert = await this.prisma.signingCertificate.findFirst({
      where: { id: input.credentialID, organisationId, deletedAt: null, status: 'ACTIVE' },
    });

    if (!cert) {
      throw new NotFoundError('Credential not found.');
    }

    const sad = `sad_${generateToken(24)}`;
    const expiresInSeconds = 300;
    const expiresAt = Date.now() + expiresInSeconds * 1000;

    CscService.sadStore.set(sad, {
      credentialId: cert.id,
      organisationId,
      expiresAt,
    });

    return {
      SAD: sad,
      expiresIn: expiresInSeconds,
    };
  }

  async signHash(organisationId: string, input: CscSignHashInput) {
    if (!input.hash || input.hash.length === 0) {
      throw new BadRequestError('Missing hash array for signature.');
    }

    if (input.SAD) {
      const entry = CscService.sadStore.get(input.SAD);
      if (
        !entry ||
        entry.expiresAt < Date.now() ||
        entry.credentialId !== input.credentialID ||
        entry.organisationId !== organisationId
      ) {
        throw new UnauthorizedError('Invalid or expired Server Authorisation Data (SAD).');
      }
    }

    const cert = await this.prisma.signingCertificate.findFirst({
      where: { id: input.credentialID, organisationId, deletedAt: null },
    });

    if (!cert) {
      throw new NotFoundError('Signing credential not found.');
    }

    const algorithm = (normalizeAlgorithmId(cert.algorithm) || 'RSA_2048') as KeyAlgorithm;
    const keyVersion = this.keyCustodyService.identifyKeyVersion(cert);
    const keyId = cert.pkcs11KeyId || cert.id;
    const useExternal = this.signingClient.configured && !isPostQuantumAlgorithm(algorithm);

    let persistedPrivateKeyPem: string | null = null;
    if (!useExternal) {
      if ((cert as any).encryptedPrivateKey) {
        persistedPrivateKeyPem = await this.keyCustodyService.decryptPrivateKeyFromStorage(
          (cert as any).encryptedPrivateKey,
          { organisationId, keyId, algorithm, keyVersion },
          this.masterKey,
        );
      } else {
        const ephemeral = await this.keyCustodyService.generateKeyPair(algorithm, { keyVersion });
        persistedPrivateKeyPem = ephemeral.privateKeyPem;
      }
    }

    const signatures: string[] = [];

    for (const hashBase64 of input.hash) {
      let sigBase64: string;
      if (useExternal) {
        const signed = await this.signingClient.signHash({
          organisationId,
          certificateId: cert.id,
          hashBase64,
        });
        sigBase64 = signed.signature;
      } else {
        sigBase64 = await this.keyCustodyService.signHash({
          keyId,
          privateKeyPem: persistedPrivateKeyPem!,
          algorithm,
          hashBase64,
        });
      }

      signatures.push(sigBase64);
    }

    return {
      signatures,
      algorithm,
      keyVersion,
    };
  }

  async timestamp(input: CscTimestampInput) {
    if (!input.hash) {
      throw new BadRequestError('Missing document hash for timestamping.');
    }

    const result = await this.tsaService.requestTimestamp(input.hash, {
      pqcPreferred: input.pqcPreferred ?? true,
    });

    return {
      timestamp: result.tokenBase64,
      provider: result.provider,
      timestampAlgorithm: result.timestampAlgorithm || null,
      quantumResistant: Boolean(result.quantumResistant),
    };
  }
}
