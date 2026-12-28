import { BadRequestError } from '../utils/errors.js';
import {
  base64ToBytes as asn1Base64ToBytes,
  bytesToBase64 as asn1BytesToBase64,
  derToPem as asn1DerToPem,
  parseX509CertificateDer,
  pemToDer as asn1PemToDer,
} from '../crypto/asn1.js';
import {
  decryptPrivateKey,
  encryptPrivateKey,
  type KeyEncryptionContext,
} from '../crypto/key-encryption.js';
import { normalizeAlgorithmId } from '../crypto/oids.js';
import { NoblePqcProvider } from '../crypto/providers/noble-pqc-provider.js';
import {
  CryptoRegistry,
  defaultCryptoRegistry,
  type RuntimeCryptoCapabilities,
} from '../crypto/registry.js';
import type { HashAlgorithmName, ImportedPublicKey, SigningAlgorithm } from '../crypto/types.js';

export type KeyAlgorithm = SigningAlgorithm;

export interface GeneratedKeyPair {
  keyId: string;
  algorithm: KeyAlgorithm;
  keyVersion: number;
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
  provider: 'webcrypto' | 'noble-pqc';
  nonExtractableSupported: boolean;
}

export interface SignHashOptions {
  keyId: string;
  privateKeyPem: string;
  algorithm: KeyAlgorithm;
  hashBase64: string;
  hashAlgorithm?: HashAlgorithmName;
  context?: Uint8Array;
}

/**
 * Modular key custody service supporting classical (RSA, ECDSA) and post-quantum
 * (ML-DSA-44/65/87, SLH-DSA) algorithms with tenant-bound AES-256-GCM envelope encryption.
 */
export class KeyCustodyService {
  constructor(private readonly registry: CryptoRegistry = defaultCryptoRegistry) {}

  async probeRuntimeCapabilities(): Promise<RuntimeCryptoCapabilities> {
    return this.registry.probeRuntimeCapabilities();
  }

  /**
   * Generates a new cryptographic key pair within the key custody boundary.
   */
  async generateKeyPair(
    algorithm: KeyAlgorithm = 'ML_DSA_65',
    options?: { keyId?: string; keyVersion?: number },
  ): Promise<GeneratedKeyPair> {
    const normalized = normalizeAlgorithmId(algorithm);
    if (!normalized) {
      throw new BadRequestError(`Unsupported key algorithm: ${algorithm}`);
    }

    try {
      const material = await this.registry.generateKeyPair(normalized, options);
      return {
        keyId: material.keyId,
        algorithm: material.algorithm,
        keyVersion: material.keyVersion,
        publicKeyPem: material.publicKeyPem,
        privateKeyPem: material.privateKeyPem,
        fingerprint: material.fingerprint,
        provider: material.provider,
        nonExtractableSupported: material.nonExtractableSupported,
      };
    } catch (error) {
      if (error instanceof BadRequestError) throw error;
      throw new Error(`Failed to generate cryptographic key pair: ${(error as Error).message}`);
    }
  }

  /**
   * Signs a pre-computed hash or message bytes using the designated private key.
   * Returns base64-encoded signature bytes.
   */
  async signHash(options: SignHashOptions): Promise<string> {
    const normalized = normalizeAlgorithmId(options.algorithm);
    if (!normalized) {
      throw new BadRequestError(`Unsupported algorithm: ${options.algorithm}`);
    }
    const digestBytes = this.base64ToBytes(options.hashBase64);

    try {
      const privateKeyDer = this.pemToDer(options.privateKeyPem);
      const signature = await this.registry.sign(normalized, privateKeyDer, digestBytes, {
        hashAlgorithm: options.hashAlgorithm,
        context: options.context,
      });
      return this.bytesToBase64(signature);
    } catch (error) {
      if (error instanceof BadRequestError) throw error;
      throw new Error(`Cryptographic signing operation failed: ${(error as Error).message}`);
    }
  }

  /**
   * Signs raw bytes (e.g. CMS SignedAttributes DER or TBS Certificate DER) and returns raw Uint8Array.
   */
  async signBytes(
    algorithm: KeyAlgorithm,
    privateKeyPem: string,
    data: Uint8Array,
    options?: { hashAlgorithm?: HashAlgorithmName; context?: Uint8Array },
  ): Promise<Uint8Array> {
    const normalized = normalizeAlgorithmId(algorithm);
    if (!normalized) {
      throw new BadRequestError(`Unsupported algorithm: ${algorithm}`);
    }
    const privateKeyDer = this.pemToDer(privateKeyPem);
    return this.registry.sign(normalized, privateKeyDer, data, options);
  }

  /**
   * Verifies a digital signature against a digest/message and SPKI public key or X.509 certificate PEM.
   */
  async verifySignature(
    publicKeyOrCertPem: string,
    algorithm: KeyAlgorithm,
    digestBase64: string,
    signatureBase64: string,
  ): Promise<boolean> {
    try {
      const normalized = normalizeAlgorithmId(algorithm);
      if (!normalized) return false;
      const digestBytes = this.base64ToBytes(digestBase64);
      const signatureBytes = this.base64ToBytes(signatureBase64);
      const spkiBytes = this.extractPublicKeyDer(publicKeyOrCertPem);

      return await this.registry.verify(normalized, spkiBytes, digestBytes, signatureBytes);
    } catch {
      return false;
    }
  }

  /**
   * Verifies raw bytes directly against an SPKI public key or X.509 certificate PEM.
   */
  async verifyBytes(
    publicKeyOrCertPem: string,
    algorithm: KeyAlgorithm,
    data: Uint8Array,
    signature: Uint8Array,
    options?: { hashAlgorithm?: HashAlgorithmName; context?: Uint8Array },
  ): Promise<boolean> {
    try {
      const normalized = normalizeAlgorithmId(algorithm);
      if (!normalized) return false;
      const spkiBytes = this.extractPublicKeyDer(publicKeyOrCertPem);
      return await this.registry.verify(normalized, spkiBytes, data, signature, options);
    } catch {
      return false;
    }
  }

  exportPublicKey(algorithm: KeyAlgorithm, publicKeyBytes: Uint8Array): string {
    return this.registry.exportPublicKeyPem(algorithm, publicKeyBytes);
  }

  derivePublicKeyPem(algorithm: KeyAlgorithm, privateKeyPem: string): string {
    const pqc = new NoblePqcProvider();
    const spkiDer = pqc.derivePublicKeyDer(algorithm, this.pemToDer(privateKeyPem));
    return this.derToPem(spkiDer, 'PUBLIC KEY');
  }

  async importPublicKey(pemOrDer: string | Uint8Array): Promise<ImportedPublicKey> {
    return this.registry.importPublicKey(pemOrDer);
  }

  identifyAlgorithm(input: string | Uint8Array): SigningAlgorithm | null {
    if (typeof input === 'string' && input.includes('BEGIN CERTIFICATE')) {
      try {
        return parseX509CertificateDer(this.pemToDer(input)).publicKeyAlgorithm;
      } catch {
        return null;
      }
    }
    return this.registry.identifyAlgorithm(input);
  }

  identifyKeyVersion(record: { keyVersion?: number | null; metadata?: unknown }): number {
    return this.registry.identifyKeyVersion(record);
  }

  async encryptPrivateKeyForStorage(
    privateKeyPem: string,
    ctx: KeyEncryptionContext,
    masterKey?: string,
  ): Promise<string> {
    return encryptPrivateKey(privateKeyPem, ctx, masterKey);
  }

  async decryptPrivateKeyFromStorage(
    encryptedEnvelope: string,
    ctx: KeyEncryptionContext,
    masterKey?: string,
  ): Promise<string> {
    return decryptPrivateKey(encryptedEnvelope, ctx, masterKey);
  }

  private extractPublicKeyDer(publicKeyOrCertPem: string): Uint8Array {
    const der = this.pemToDer(publicKeyOrCertPem);
    if (publicKeyOrCertPem.includes('BEGIN CERTIFICATE')) {
      return parseX509CertificateDer(der).spkiDer;
    }
    return der;
  }

  /** Converts DER ArrayBuffer to formatted PEM string */
  derToPem(der: ArrayBuffer | Uint8Array, type: string): string {
    const bytes = der instanceof Uint8Array ? der : new Uint8Array(der);
    return asn1DerToPem(bytes, type);
  }

  /** Converts PEM string to DER Uint8Array */
  pemToDer(pem: string): Uint8Array {
    return asn1PemToDer(pem);
  }

  /** Computes SHA-256 fingerprint of DER-encoded public key */
  async computeFingerprint(der: ArrayBuffer | Uint8Array): Promise<string> {
    const bytes = der instanceof Uint8Array ? der : new Uint8Array(der);
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(':')
      .toUpperCase();
  }

  bytesToBase64(bytes: Uint8Array): string {
    return asn1BytesToBase64(bytes);
  }

  base64ToBytes(base64: string): Uint8Array {
    return asn1Base64ToBytes(base64);
  }
}
