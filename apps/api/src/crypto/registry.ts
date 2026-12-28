import { decodeSpkiPublicKey, derToPem, encodePqcSpkiPublicKey, pemToDer } from './asn1.js';
import { ALGORITHM_REGISTRY, isPostQuantumAlgorithm, normalizeAlgorithmId } from './oids.js';
import { NoblePqcProvider } from './providers/noble-pqc-provider.js';
import { WebCryptoProvider } from './providers/webcrypto-provider.js';
import type {
  AlgorithmDescriptor,
  CryptoOperationOptions,
  CryptoProvider,
  GeneratedKeyMaterial,
  ImportedPublicKey,
  SigningAlgorithm,
} from './types.js';

export interface RuntimeCryptoCapabilities {
  nativeWebCryptoMlDsa65: boolean;
  nonExtractableMlDsa65: boolean;
  activeMlDsaProvider: 'webcrypto' | 'noble-pqc';
  supportedAlgorithms: SigningAlgorithm[];
}

export class CryptoRegistry {
  private readonly webCrypto: WebCryptoProvider;
  private readonly noblePqc: NoblePqcProvider;

  constructor(webCrypto = new WebCryptoProvider(), noblePqc = new NoblePqcProvider()) {
    this.webCrypto = webCrypto;
    this.noblePqc = noblePqc;
  }

  getDescriptor(algorithm: string): AlgorithmDescriptor {
    const normalized = normalizeAlgorithmId(algorithm);
    if (!normalized) {
      throw new Error(`Unsupported cryptographic algorithm: ${algorithm}`);
    }
    return ALGORITHM_REGISTRY[normalized];
  }

  listSupportedAlgorithms(): AlgorithmDescriptor[] {
    return Object.values(ALGORITHM_REGISTRY);
  }

  async probeRuntimeCapabilities(): Promise<RuntimeCryptoCapabilities> {
    const mlDsaProbe = await this.webCrypto.probeNativeMlDsa('ML_DSA_65');
    return {
      nativeWebCryptoMlDsa65: mlDsaProbe.supported,
      nonExtractableMlDsa65: mlDsaProbe.nonExtractable,
      activeMlDsaProvider: mlDsaProbe.supported ? 'webcrypto' : 'noble-pqc',
      supportedAlgorithms: Object.keys(ALGORITHM_REGISTRY) as SigningAlgorithm[],
    };
  }

  async resolveProvider(algorithm: SigningAlgorithm): Promise<CryptoProvider> {
    const descriptor = this.getDescriptor(algorithm);
    if (descriptor.family === 'RSA' || descriptor.family === 'ECDSA') {
      return this.webCrypto;
    }
    if (await this.webCrypto.supportsAlgorithm(algorithm)) {
      return this.webCrypto;
    }
    if (await this.noblePqc.supportsAlgorithm(algorithm)) {
      return this.noblePqc;
    }
    throw new Error(`No crypto provider available for ${algorithm}`);
  }

  async generateKeyPair(
    algorithm: string,
    options?: { keyId?: string; keyVersion?: number },
  ): Promise<GeneratedKeyMaterial> {
    const normalized = this.getDescriptor(algorithm).id;
    const provider = await this.resolveProvider(normalized);
    return provider.generateKeyPair(normalized, options);
  }

  async sign(
    algorithm: string,
    privateKeyBytes: Uint8Array,
    data: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<Uint8Array> {
    const normalized = this.getDescriptor(algorithm).id;
    const provider = await this.resolveProvider(normalized);
    return provider.sign(normalized, privateKeyBytes, data, options);
  }

  async verify(
    algorithm: string,
    publicKeyBytes: Uint8Array,
    data: Uint8Array,
    signature: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<boolean> {
    const normalized = this.getDescriptor(algorithm).id;
    const provider = await this.resolveProvider(normalized);
    return provider.verify(normalized, publicKeyBytes, data, signature, options);
  }

  exportPublicKeyPem(algorithm: string, publicKeyBytes: Uint8Array): string {
    const normalized = this.getDescriptor(algorithm).id;
    if (normalized.startsWith('ML_DSA') || normalized.startsWith('SLH_DSA')) {
      const der =
        publicKeyBytes[0] === 0x30
          ? publicKeyBytes
          : encodePqcSpkiPublicKey(normalized, publicKeyBytes);
      return derToPem(der, 'PUBLIC KEY');
    }
    return derToPem(publicKeyBytes, 'PUBLIC KEY');
  }

  async importPublicKey(pemOrDer: string | Uint8Array): Promise<ImportedPublicKey> {
    const der =
      typeof pemOrDer === 'string'
        ? pemToDer(pemOrDer)
        : pemOrDer[0] === 0x2d
          ? pemToDer(new TextDecoder().decode(pemOrDer))
          : pemOrDer;
    const decoded = decodeSpkiPublicKey(der);
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(decoded.spkiDer));
    const fingerprint = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(':')
      .toUpperCase();

    return {
      algorithm: decoded.algorithm,
      publicKeyBytes: decoded.spkiDer,
      publicKeyPem: derToPem(decoded.spkiDer, 'PUBLIC KEY'),
      fingerprint,
    };
  }

  identifyAlgorithm(input: string | Uint8Array): SigningAlgorithm | null {
    if (typeof input === 'string') {
      const direct = normalizeAlgorithmId(input);
      if (direct) return direct;
      if (input.includes('-----BEGIN')) {
        try {
          return decodeSpkiPublicKey(pemToDer(input)).algorithm;
        } catch {
          return null;
        }
      }
      return null;
    }
    try {
      return decodeSpkiPublicKey(input).algorithm;
    } catch {
      return null;
    }
  }

  identifyKeyVersion(record: { keyVersion?: number | null; metadata?: unknown }): number {
    if (typeof record.keyVersion === 'number' && record.keyVersion >= 1) {
      return record.keyVersion;
    }
    const meta = record.metadata as Record<string, unknown> | undefined;
    if (meta && typeof meta.keyVersion === 'number' && meta.keyVersion >= 1) {
      return meta.keyVersion;
    }
    return 1;
  }

  isQuantumResistant(algorithm: string): boolean {
    return isPostQuantumAlgorithm(algorithm);
  }
}

export const defaultCryptoRegistry = new CryptoRegistry();
