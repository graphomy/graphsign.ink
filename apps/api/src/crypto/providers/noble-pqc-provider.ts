import { ml_dsa44, ml_dsa65, ml_dsa87, type DSA } from '@noble/post-quantum/ml-dsa.js';
import {
  slh_dsa_sha2_128f,
  slh_dsa_sha2_256f,
  slh_dsa_sha2_256s,
  type SphincsSigner,
} from '@noble/post-quantum/slh-dsa.js';
import {
  bytesToHex,
  decodePkcs8PrivateKey,
  decodeSpkiPublicKey,
  derToPem,
  encodePqcPkcs8PrivateKey,
  encodePqcSpkiPublicKey,
  pemToDer,
} from '../asn1.js';
import type {
  CryptoOperationOptions,
  CryptoProvider,
  GeneratedKeyMaterial,
  SigningAlgorithm,
} from '../types.js';

type PqcSigner = DSA | SphincsSigner;

const PQC_SIGNER_TABLE: Partial<Record<SigningAlgorithm, PqcSigner>> = {
  ML_DSA_44: ml_dsa44,
  ML_DSA_65: ml_dsa65,
  ML_DSA_87: ml_dsa87,
  SLH_DSA_SHA2_128F: slh_dsa_sha2_128f,
  SLH_DSA_SHA2_256S: slh_dsa_sha2_256s,
  SLH_DSA_SHA2_256F: slh_dsa_sha2_256f,
};

async function computeFingerprint(spkiDer: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(spkiDer));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(':')
    .toUpperCase();
}

export class NoblePqcProvider implements CryptoProvider {
  readonly name = 'noble-pqc' as const;
  readonly supportedAlgorithms: readonly SigningAlgorithm[] = [
    'ML_DSA_44',
    'ML_DSA_65',
    'ML_DSA_87',
    'SLH_DSA_SHA2_128F',
    'SLH_DSA_SHA2_256S',
    'SLH_DSA_SHA2_256F',
  ];

  async supportsAlgorithm(algorithm: SigningAlgorithm): Promise<boolean> {
    return algorithm in PQC_SIGNER_TABLE;
  }

  private getSigner(algorithm: SigningAlgorithm): PqcSigner {
    const signer = PQC_SIGNER_TABLE[algorithm];
    if (!signer) {
      throw new Error(`NoblePqcProvider does not support algorithm: ${algorithm}`);
    }
    return signer;
  }

  async generateKeyPair(
    algorithm: SigningAlgorithm,
    options?: { keyId?: string; keyVersion?: number },
  ): Promise<GeneratedKeyMaterial> {
    const signer = this.getSigner(algorithm);
    const keyId = options?.keyId || `key_${bytesToHex(crypto.getRandomValues(new Uint8Array(12)))}`;
    const keyVersion = options?.keyVersion || 1;

    const seedLen = signer.lengths.seed || 32;
    const seed = crypto.getRandomValues(new Uint8Array(seedLen));
    const { publicKey, secretKey } = signer.keygen(seed);

    const spkiDer = encodePqcSpkiPublicKey(algorithm, publicKey);
    const pkcs8Der = encodePqcPkcs8PrivateKey(algorithm, secretKey);

    return {
      keyId,
      algorithm,
      keyVersion,
      publicKeyBytes: spkiDer,
      privateKeyBytes: pkcs8Der,
      publicKeyPem: derToPem(spkiDer, 'PUBLIC KEY'),
      privateKeyPem: derToPem(pkcs8Der, 'PRIVATE KEY'),
      fingerprint: await computeFingerprint(spkiDer),
      provider: 'noble-pqc',
      nonExtractableSupported: false,
    };
  }

  async sign(
    algorithm: SigningAlgorithm,
    privateKeyBytes: Uint8Array,
    data: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<Uint8Array> {
    const signer = this.getSigner(algorithm);
    const rawSecret = this.resolveRawPrivateKey(algorithm, signer, privateKeyBytes);
    const sigOpts = options?.context ? { context: options.context } : undefined;
    return new Uint8Array(signer.sign(data, rawSecret, sigOpts));
  }

  derivePublicKeyDer(algorithm: SigningAlgorithm, privateKeyBytes: Uint8Array): Uint8Array {
    const signer = this.getSigner(algorithm);
    const rawSecret = this.resolveRawPrivateKey(algorithm, signer, privateKeyBytes);
    const rawPublic = signer.getPublicKey(rawSecret);
    return encodePqcSpkiPublicKey(algorithm, rawPublic);
  }

  async verify(
    algorithm: SigningAlgorithm,
    publicKeyBytes: Uint8Array,
    data: Uint8Array,
    signature: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<boolean> {
    try {
      const signer = this.getSigner(algorithm);
      const rawPublic = this.resolveRawPublicKey(algorithm, signer, publicKeyBytes);
      if (signer.lengths.publicKey && rawPublic.length !== signer.lengths.publicKey) {
        return false;
      }
      if (signer.lengths.signature && signature.length !== signer.lengths.signature) {
        return false;
      }
      const sigOpts = options?.context ? { context: options.context } : undefined;
      return signer.verify(signature, data, rawPublic, sigOpts);
    } catch {
      return false;
    }
  }

  private resolveRawPublicKey(
    algorithm: SigningAlgorithm,
    signer: PqcSigner,
    input: Uint8Array,
  ): Uint8Array {
    if (input.length > 10 && input[0] === 0x2d && input[1] === 0x2d) {
      input = pemToDer(new TextDecoder().decode(input));
    }
    if (signer.lengths.publicKey && input.length === signer.lengths.publicKey) {
      return input;
    }
    if (input[0] === 0x30) {
      const decoded = decodeSpkiPublicKey(input);
      if (decoded.algorithm !== algorithm) {
        throw new Error(
          `Public key algorithm mismatch: expected ${algorithm}, got ${decoded.algorithm}`,
        );
      }
      return decoded.rawPublicKey;
    }
    return input;
  }

  private resolveRawPrivateKey(
    algorithm: SigningAlgorithm,
    signer: PqcSigner,
    input: Uint8Array,
  ): Uint8Array {
    if (input.length > 10 && input[0] === 0x2d && input[1] === 0x2d) {
      input = pemToDer(new TextDecoder().decode(input));
    }
    if (signer.lengths.secretKey && input.length === signer.lengths.secretKey) {
      return input;
    }
    if (signer.lengths.seed && input.length === signer.lengths.seed) {
      return signer.keygen(input).secretKey;
    }
    if (input[0] === 0x30) {
      const decoded = decodePkcs8PrivateKey(input);
      if (decoded.algorithm !== algorithm) {
        throw new Error(
          `Private key algorithm mismatch: expected ${algorithm}, got ${decoded.algorithm}`,
        );
      }
      const raw = decoded.rawPrivateKey;
      if (signer.lengths.seed && raw.length === signer.lengths.seed) {
        return signer.keygen(raw).secretKey;
      }
      if (signer.lengths.secretKey && raw.length === signer.lengths.secretKey) {
        return raw;
      }
      return raw;
    }
    return input;
  }
}
