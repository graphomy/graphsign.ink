export type SigningAlgorithm =
  | 'RSA_2048'
  | 'RSA_4096'
  | 'ECDSA_P256'
  | 'ECDSA_P384'
  | 'ML_DSA_44'
  | 'ML_DSA_65'
  | 'ML_DSA_87'
  | 'SLH_DSA_SHA2_128F'
  | 'SLH_DSA_SHA2_256S'
  | 'SLH_DSA_SHA2_256F';

export type AlgorithmFamily = 'RSA' | 'ECDSA' | 'ML_DSA' | 'SLH_DSA';

export type HashAlgorithmName = 'SHA-256' | 'SHA-384' | 'SHA-512';

export type QuantumResistanceLevel = 'POST_QUANTUM' | 'CLASSICAL_VULNERABLE';

export interface AlgorithmDescriptor {
  id: SigningAlgorithm;
  family: AlgorithmFamily;
  displayName: string;
  standard: string;
  oid: string;
  spkiOid: string;
  digestAlgorithm: HashAlgorithmName;
  quantumResistant: boolean;
  classification: QuantumResistanceLevel;
  policyStatus: 'PREFERRED' | 'SUPPORTED' | 'LEGACY';
  webCryptoAlgorithm?: string;
  expectedPublicKeyBytes?: number;
  expectedSignatureBytes?: number;
}

export interface GeneratedKeyMaterial {
  keyId: string;
  algorithm: SigningAlgorithm;
  keyVersion: number;
  publicKeyBytes: Uint8Array;
  privateKeyBytes: Uint8Array;
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
  provider: 'webcrypto' | 'noble-pqc';
  nonExtractableSupported: boolean;
}

export interface ImportedPublicKey {
  algorithm: SigningAlgorithm;
  publicKeyBytes: Uint8Array;
  publicKeyPem: string;
  fingerprint: string;
}

export interface CryptoOperationOptions {
  /** Optional FIPS 204 / 205 domain separation context bytes. */
  context?: Uint8Array;
  /** Override digest algorithm when supported (defaults to algorithm's canonical digest). */
  hashAlgorithm?: HashAlgorithmName;
  /** True when the input payload is already a pre-computed message digest. */
  prehashed?: boolean;
}

export interface CryptoProvider {
  readonly name: 'webcrypto' | 'noble-pqc';
  readonly supportedAlgorithms: readonly SigningAlgorithm[];

  supportsAlgorithm(algorithm: SigningAlgorithm): Promise<boolean>;

  generateKeyPair(
    algorithm: SigningAlgorithm,
    options?: { keyId?: string; keyVersion?: number },
  ): Promise<GeneratedKeyMaterial>;

  sign(
    algorithm: SigningAlgorithm,
    privateKeyBytes: Uint8Array,
    data: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<Uint8Array>;

  verify(
    algorithm: SigningAlgorithm,
    publicKeyBytes: Uint8Array,
    data: Uint8Array,
    signature: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<boolean>;
}
