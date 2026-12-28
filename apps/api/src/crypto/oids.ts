import type { AlgorithmDescriptor, HashAlgorithmName, SigningAlgorithm } from './types.js';

export const CMS_OIDS = {
  DATA: '1.2.840.113549.1.7.1',
  SIGNED_DATA: '1.2.840.113549.1.7.2',
  CONTENT_TYPE: '1.2.840.113549.1.9.3',
  MESSAGE_DIGEST: '1.2.840.113549.1.9.4',
  SIGNING_TIME: '1.2.840.113549.1.9.5',
  SIGNING_CERTIFICATE_V2: '1.2.840.113549.1.9.16.2.47',
  TIME_STAMP_TOKEN: '1.2.840.113549.1.9.16.2.14',
  TST_INFO: '1.2.840.113549.1.9.16.1.4',
  KP_TIME_STAMPING: '1.3.6.1.5.5.7.3.8',
  EMAIL_PROTECTION: '1.3.6.1.5.5.7.3.4',
  BASIC_CONSTRAINTS: '2.5.29.19',
  KEY_USAGE: '2.5.29.15',
  EXT_KEY_USAGE: '2.5.29.37',
  SUBJECT_KEY_ID: '2.5.29.14',
  CN: '2.5.4.3',
  COUNTRY: '2.5.4.6',
  LOCALITY: '2.5.4.7',
  STATE: '2.5.4.8',
  ORGANIZATION: '2.5.4.10',
  ORG_UNIT: '2.5.4.11',
  EMAIL_ADDRESS: '1.2.840.113549.1.9.1',
} as const;

export const HASH_OIDS: Record<HashAlgorithmName, string> = {
  'SHA-256': '2.16.840.1.101.3.4.2.1',
  'SHA-384': '2.16.840.1.101.3.4.2.2',
  'SHA-512': '2.16.840.1.101.3.4.2.3',
};

export const OID_TO_HASH: Record<string, HashAlgorithmName> = {
  '2.16.840.1.101.3.4.2.1': 'SHA-256',
  '2.16.840.1.101.3.4.2.2': 'SHA-384',
  '2.16.840.1.101.3.4.2.3': 'SHA-512',
};

export const ALGORITHM_REGISTRY: Record<SigningAlgorithm, AlgorithmDescriptor> = {
  ML_DSA_65: {
    id: 'ML_DSA_65',
    family: 'ML_DSA',
    displayName: 'ML-DSA-65 (NIST FIPS 204)',
    standard: 'FIPS 204 / RFC 9882',
    oid: '2.16.840.1.101.3.4.3.18',
    spkiOid: '2.16.840.1.101.3.4.3.18',
    digestAlgorithm: 'SHA-512',
    quantumResistant: true,
    classification: 'POST_QUANTUM',
    policyStatus: 'PREFERRED',
    webCryptoAlgorithm: 'ML-DSA-65',
    expectedPublicKeyBytes: 1952,
    expectedSignatureBytes: 3309,
  },
  ML_DSA_44: {
    id: 'ML_DSA_44',
    family: 'ML_DSA',
    displayName: 'ML-DSA-44 (NIST FIPS 204)',
    standard: 'FIPS 204 / RFC 9882',
    oid: '2.16.840.1.101.3.4.3.17',
    spkiOid: '2.16.840.1.101.3.4.3.17',
    digestAlgorithm: 'SHA-512',
    quantumResistant: true,
    classification: 'POST_QUANTUM',
    policyStatus: 'SUPPORTED',
    webCryptoAlgorithm: 'ML-DSA-44',
    expectedPublicKeyBytes: 1312,
    expectedSignatureBytes: 2420,
  },
  ML_DSA_87: {
    id: 'ML_DSA_87',
    family: 'ML_DSA',
    displayName: 'ML-DSA-87 (NIST FIPS 204)',
    standard: 'FIPS 204 / RFC 9882',
    oid: '2.16.840.1.101.3.4.3.19',
    spkiOid: '2.16.840.1.101.3.4.3.19',
    digestAlgorithm: 'SHA-512',
    quantumResistant: true,
    classification: 'POST_QUANTUM',
    policyStatus: 'SUPPORTED',
    webCryptoAlgorithm: 'ML-DSA-87',
    expectedPublicKeyBytes: 2592,
    expectedSignatureBytes: 4627,
  },
  SLH_DSA_SHA2_128F: {
    id: 'SLH_DSA_SHA2_128F',
    family: 'SLH_DSA',
    displayName: 'SLH-DSA-SHA2-128f (NIST FIPS 205)',
    standard: 'FIPS 205',
    oid: '2.16.840.1.101.3.4.3.21',
    spkiOid: '2.16.840.1.101.3.4.3.21',
    digestAlgorithm: 'SHA-256',
    quantumResistant: true,
    classification: 'POST_QUANTUM',
    policyStatus: 'SUPPORTED',
    expectedPublicKeyBytes: 32,
    expectedSignatureBytes: 17088,
  },
  SLH_DSA_SHA2_256S: {
    id: 'SLH_DSA_SHA2_256S',
    family: 'SLH_DSA',
    displayName: 'SLH-DSA-SHA2-256s (NIST FIPS 205)',
    standard: 'FIPS 205',
    oid: '2.16.840.1.101.3.4.3.24',
    spkiOid: '2.16.840.1.101.3.4.3.24',
    digestAlgorithm: 'SHA-512',
    quantumResistant: true,
    classification: 'POST_QUANTUM',
    policyStatus: 'SUPPORTED',
    expectedPublicKeyBytes: 64,
    expectedSignatureBytes: 29792,
  },
  SLH_DSA_SHA2_256F: {
    id: 'SLH_DSA_SHA2_256F',
    family: 'SLH_DSA',
    displayName: 'SLH-DSA-SHA2-256f (NIST FIPS 205)',
    standard: 'FIPS 205',
    oid: '2.16.840.1.101.3.4.3.25',
    spkiOid: '2.16.840.1.101.3.4.3.25',
    digestAlgorithm: 'SHA-512',
    quantumResistant: true,
    classification: 'POST_QUANTUM',
    policyStatus: 'SUPPORTED',
    expectedPublicKeyBytes: 64,
    expectedSignatureBytes: 49856,
  },
  RSA_2048: {
    id: 'RSA_2048',
    family: 'RSA',
    displayName: 'RSA-2048 (PKCS#1 v1.5 / SHA-256)',
    standard: 'RFC 8017 / PKCS#1',
    oid: '1.2.840.113549.1.1.11',
    spkiOid: '1.2.840.113549.1.1.1',
    digestAlgorithm: 'SHA-256',
    quantumResistant: false,
    classification: 'CLASSICAL_VULNERABLE',
    policyStatus: 'LEGACY',
  },
  RSA_4096: {
    id: 'RSA_4096',
    family: 'RSA',
    displayName: 'RSA-4096 (PKCS#1 v1.5 / SHA-256)',
    standard: 'RFC 8017 / PKCS#1',
    oid: '1.2.840.113549.1.1.11',
    spkiOid: '1.2.840.113549.1.1.1',
    digestAlgorithm: 'SHA-256',
    quantumResistant: false,
    classification: 'CLASSICAL_VULNERABLE',
    policyStatus: 'LEGACY',
  },
  ECDSA_P256: {
    id: 'ECDSA_P256',
    family: 'ECDSA',
    displayName: 'ECDSA P-256 (SHA-256)',
    standard: 'FIPS 186-5 / SEC2',
    oid: '1.2.840.10045.4.3.2',
    spkiOid: '1.2.840.10045.2.1',
    digestAlgorithm: 'SHA-256',
    quantumResistant: false,
    classification: 'CLASSICAL_VULNERABLE',
    policyStatus: 'LEGACY',
  },
  ECDSA_P384: {
    id: 'ECDSA_P384',
    family: 'ECDSA',
    displayName: 'ECDSA P-384 (SHA-384)',
    standard: 'FIPS 186-5 / SEC2',
    oid: '1.2.840.10045.4.3.3',
    spkiOid: '1.2.840.10045.2.1',
    digestAlgorithm: 'SHA-384',
    quantumResistant: false,
    classification: 'CLASSICAL_VULNERABLE',
    policyStatus: 'LEGACY',
  },
};

export const EC_CURVE_OIDS: Record<'ECDSA_P256' | 'ECDSA_P384', string> = {
  ECDSA_P256: '1.2.840.10045.3.1.7', // prime256v1
  ECDSA_P384: '1.3.132.0.34', // secp384r1
};

export const OID_TO_ALGORITHM: Record<string, SigningAlgorithm> = {
  '2.16.840.1.101.3.4.3.17': 'ML_DSA_44',
  '2.16.840.1.101.3.4.3.18': 'ML_DSA_65',
  '2.16.840.1.101.3.4.3.19': 'ML_DSA_87',
  '2.16.840.1.101.3.4.3.21': 'SLH_DSA_SHA2_128F',
  '2.16.840.1.101.3.4.3.24': 'SLH_DSA_SHA2_256S',
  '2.16.840.1.101.3.4.3.25': 'SLH_DSA_SHA2_256F',
  '1.2.840.113549.1.1.11': 'RSA_2048',
  '1.2.840.113549.1.1.12': 'RSA_2048',
  '1.2.840.113549.1.1.13': 'RSA_2048',
  '1.2.840.113549.1.1.1': 'RSA_2048',
  '1.2.840.10045.4.3.2': 'ECDSA_P256',
  '1.2.840.10045.4.3.3': 'ECDSA_P384',
};

export function normalizeAlgorithmId(input: string): SigningAlgorithm | null {
  const upper = input.trim().toUpperCase().replace(/-/g, '_');
  if (upper in ALGORITHM_REGISTRY) {
    return upper as SigningAlgorithm;
  }
  if (upper === 'RSA') return 'RSA_2048';
  if (upper === 'ECDSA') return 'ECDSA_P256';
  if (upper === 'ML_DSA' || upper === 'MLDSA65') return 'ML_DSA_65';
  if (upper === 'MLDSA44') return 'ML_DSA_44';
  if (upper === 'MLDSA87') return 'ML_DSA_87';
  if (input in OID_TO_ALGORITHM) {
    return OID_TO_ALGORITHM[input]!;
  }
  return null;
}

export function isPostQuantumAlgorithm(algorithm: string): boolean {
  const normalized = normalizeAlgorithmId(algorithm);
  if (!normalized) return false;
  return ALGORITHM_REGISTRY[normalized].quantumResistant;
}
