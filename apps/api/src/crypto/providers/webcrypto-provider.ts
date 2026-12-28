import {
  base64ToBytes,
  bytesToHex,
  decodePkcs8PrivateKey,
  decodeSpkiPublicKey,
  derInteger,
  derNull,
  derOctetString,
  derSequence,
  derToPem,
  ecdsaDerToP1363,
  ecdsaP1363ToDer,
  encodePqcPkcs8PrivateKey,
  encodePqcSpkiPublicKey,
  oidToDer,
  pemToDer,
} from '../asn1.js';
import { ALGORITHM_REGISTRY } from '../oids.js';
import type {
  CryptoOperationOptions,
  CryptoProvider,
  GeneratedKeyMaterial,
  SigningAlgorithm,
} from '../types.js';

const probeCache = new Map<string, { supported: boolean; nonExtractable: boolean }>();

async function computeSpkiFingerprint(spkiDer: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(spkiDer));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(':')
    .toUpperCase();
}

export class WebCryptoProvider implements CryptoProvider {
  readonly name = 'webcrypto' as const;
  readonly supportedAlgorithms: readonly SigningAlgorithm[] = [
    'RSA_2048',
    'RSA_4096',
    'ECDSA_P256',
    'ECDSA_P384',
    'ML_DSA_44',
    'ML_DSA_65',
    'ML_DSA_87',
  ];

  async probeNativeMlDsa(
    algorithm: 'ML_DSA_44' | 'ML_DSA_65' | 'ML_DSA_87' = 'ML_DSA_65',
  ): Promise<{ supported: boolean; nonExtractable: boolean }> {
    const cached = probeCache.get(algorithm);
    if (cached) return cached;

    const webCryptoName = ALGORITHM_REGISTRY[algorithm].webCryptoAlgorithm || 'ML-DSA-65';
    try {
      if (typeof crypto?.subtle?.generateKey !== 'function') {
        const res = { supported: false, nonExtractable: false };
        probeCache.set(algorithm, res);
        return res;
      }

      const kp = (await crypto.subtle.generateKey({ name: webCryptoName } as any, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;

      const msg = new Uint8Array([1, 2, 3, 4]);
      const sig = await crypto.subtle.sign({ name: webCryptoName } as any, kp.privateKey, msg);
      const ok = await crypto.subtle.verify({ name: webCryptoName } as any, kp.publicKey, sig, msg);

      let nonExtractable = false;
      try {
        const nonExtKp = (await crypto.subtle.generateKey({ name: webCryptoName } as any, false, [
          'sign',
          'verify',
        ])) as CryptoKeyPair;
        nonExtractable = nonExtKp.privateKey.extractable === false;
      } catch {
        nonExtractable = false;
      }

      const res = { supported: ok === true, nonExtractable };
      probeCache.set(algorithm, res);
      return res;
    } catch {
      const res = { supported: false, nonExtractable: false };
      probeCache.set(algorithm, res);
      return res;
    }
  }

  async supportsAlgorithm(algorithm: SigningAlgorithm): Promise<boolean> {
    if (algorithm.startsWith('RSA') || algorithm.startsWith('ECDSA')) {
      return typeof crypto?.subtle?.generateKey === 'function';
    }
    if (algorithm === 'ML_DSA_44' || algorithm === 'ML_DSA_65' || algorithm === 'ML_DSA_87') {
      const probe = await this.probeNativeMlDsa(algorithm);
      return probe.supported;
    }
    return false;
  }

  async generateKeyPair(
    algorithm: SigningAlgorithm,
    options?: { keyId?: string; keyVersion?: number },
  ): Promise<GeneratedKeyMaterial> {
    const keyId = options?.keyId || `key_${bytesToHex(crypto.getRandomValues(new Uint8Array(12)))}`;
    const keyVersion = options?.keyVersion || 1;

    if (algorithm === 'RSA_2048' || algorithm === 'RSA_4096') {
      const modulusLength = algorithm === 'RSA_4096' ? 4096 : 2048;
      const kp = (await crypto.subtle.generateKey(
        {
          name: 'RSASSA-PKCS1-v1_5',
          modulusLength,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
        true,
        ['sign', 'verify'],
      )) as CryptoKeyPair;

      const publicKeyBytes = new Uint8Array(
        (await crypto.subtle.exportKey('spki', kp.publicKey)) as ArrayBuffer,
      );
      const privateKeyBytes = new Uint8Array(
        (await crypto.subtle.exportKey('pkcs8', kp.privateKey)) as ArrayBuffer,
      );
      return {
        keyId,
        algorithm,
        keyVersion,
        publicKeyBytes,
        privateKeyBytes,
        publicKeyPem: derToPem(publicKeyBytes, 'PUBLIC KEY'),
        privateKeyPem: derToPem(privateKeyBytes, 'PRIVATE KEY'),
        fingerprint: await computeSpkiFingerprint(publicKeyBytes),
        provider: 'webcrypto',
        nonExtractableSupported: true,
      };
    }

    if (algorithm === 'ECDSA_P256' || algorithm === 'ECDSA_P384') {
      const namedCurve = algorithm === 'ECDSA_P384' ? 'P-384' : 'P-256';
      const kp = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve }, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;

      const publicKeyBytes = new Uint8Array(
        (await crypto.subtle.exportKey('spki', kp.publicKey)) as ArrayBuffer,
      );
      const privateKeyBytes = new Uint8Array(
        (await crypto.subtle.exportKey('pkcs8', kp.privateKey)) as ArrayBuffer,
      );
      return {
        keyId,
        algorithm,
        keyVersion,
        publicKeyBytes,
        privateKeyBytes,
        publicKeyPem: derToPem(publicKeyBytes, 'PUBLIC KEY'),
        privateKeyPem: derToPem(privateKeyBytes, 'PRIVATE KEY'),
        fingerprint: await computeSpkiFingerprint(publicKeyBytes),
        provider: 'webcrypto',
        nonExtractableSupported: true,
      };
    }

    if (algorithm === 'ML_DSA_44' || algorithm === 'ML_DSA_65' || algorithm === 'ML_DSA_87') {
      const probe = await this.probeNativeMlDsa(algorithm);
      if (!probe.supported) {
        throw new Error(`Native WebCrypto does not support ${algorithm} in this runtime.`);
      }
      const webCryptoName = ALGORITHM_REGISTRY[algorithm].webCryptoAlgorithm!;
      const kp = (await crypto.subtle.generateKey({ name: webCryptoName } as any, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;

      let publicKeyBytes: Uint8Array;
      try {
        publicKeyBytes = new Uint8Array(
          (await crypto.subtle.exportKey('spki', kp.publicKey)) as ArrayBuffer,
        );
      } catch {
        const rawPub = new Uint8Array(
          (await crypto.subtle.exportKey('raw' as any, kp.publicKey)) as ArrayBuffer,
        );
        publicKeyBytes = encodePqcSpkiPublicKey(algorithm, rawPub);
      }

      let privateKeyBytes: Uint8Array;
      try {
        privateKeyBytes = new Uint8Array(
          (await crypto.subtle.exportKey('pkcs8', kp.privateKey)) as ArrayBuffer,
        );
      } catch {
        const rawPriv = new Uint8Array(
          (await crypto.subtle.exportKey('raw-seed' as any, kp.privateKey)) as ArrayBuffer,
        );
        privateKeyBytes = encodePqcPkcs8PrivateKey(algorithm, rawPriv);
      }

      return {
        keyId,
        algorithm,
        keyVersion,
        publicKeyBytes,
        privateKeyBytes,
        publicKeyPem: derToPem(publicKeyBytes, 'PUBLIC KEY'),
        privateKeyPem: derToPem(privateKeyBytes, 'PRIVATE KEY'),
        fingerprint: await computeSpkiFingerprint(publicKeyBytes),
        provider: 'webcrypto',
        nonExtractableSupported: probe.nonExtractable,
      };
    }

    throw new Error(`WebCryptoProvider does not support algorithm: ${algorithm}`);
  }

  async sign(
    algorithm: SigningAlgorithm,
    privateKeyBytes: Uint8Array,
    data: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<Uint8Array> {
    const pkcs8Bytes = this.ensureDerBytes(privateKeyBytes);
    const dataBuf = new Uint8Array(data);

    if (algorithm === 'RSA_2048' || algorithm === 'RSA_4096') {
      const hashName = options?.hashAlgorithm || 'SHA-256';
      const rsaPkcs8 = this.ensureRsaPkcs8(privateKeyBytes, pkcs8Bytes);
      const key = await crypto.subtle.importKey(
        'pkcs8',
        new Uint8Array(rsaPkcs8),
        { name: 'RSASSA-PKCS1-v1_5', hash: hashName },
        false,
        ['sign'],
      );
      return new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, dataBuf));
    }

    if (algorithm === 'ECDSA_P256' || algorithm === 'ECDSA_P384') {
      const namedCurve = algorithm === 'ECDSA_P384' ? 'P-384' : 'P-256';
      const hashName =
        options?.hashAlgorithm || (algorithm === 'ECDSA_P384' ? 'SHA-384' : 'SHA-256');
      const key = await crypto.subtle.importKey(
        'pkcs8',
        new Uint8Array(pkcs8Bytes),
        { name: 'ECDSA', namedCurve },
        false,
        ['sign'],
      );
      const p1363Sig = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: hashName }, key, dataBuf),
      );
      return ecdsaP1363ToDer(p1363Sig);
    }

    if (algorithm === 'ML_DSA_44' || algorithm === 'ML_DSA_65' || algorithm === 'ML_DSA_87') {
      const webCryptoName = ALGORITHM_REGISTRY[algorithm].webCryptoAlgorithm!;
      let key: CryptoKey;
      try {
        key = await crypto.subtle.importKey(
          'pkcs8',
          new Uint8Array(pkcs8Bytes),
          { name: webCryptoName } as any,
          false,
          ['sign'],
        );
      } catch {
        const decoded = decodePkcs8PrivateKey(pkcs8Bytes);
        key = await crypto.subtle.importKey(
          'raw-seed' as any,
          new Uint8Array(decoded.rawPrivateKey),
          { name: webCryptoName } as any,
          false,
          ['sign'],
        );
      }
      const sig = await crypto.subtle.sign(
        { name: webCryptoName, context: options?.context } as any,
        key,
        dataBuf,
      );
      return new Uint8Array(sig);
    }

    throw new Error(`WebCryptoProvider cannot sign with ${algorithm}`);
  }

  async verify(
    algorithm: SigningAlgorithm,
    publicKeyBytes: Uint8Array,
    data: Uint8Array,
    signature: Uint8Array,
    options?: CryptoOperationOptions,
  ): Promise<boolean> {
    try {
      const spkiBytes = this.ensureDerBytes(publicKeyBytes);
      const dataBuf = new Uint8Array(data);
      const sigBuf = new Uint8Array(signature);

      if (algorithm === 'RSA_2048' || algorithm === 'RSA_4096') {
        const hashName = options?.hashAlgorithm || 'SHA-256';
        const key = await crypto.subtle.importKey(
          'spki',
          new Uint8Array(spkiBytes),
          { name: 'RSASSA-PKCS1-v1_5', hash: hashName },
          false,
          ['verify'],
        );
        return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sigBuf, dataBuf);
      }

      if (algorithm === 'ECDSA_P256' || algorithm === 'ECDSA_P384') {
        const namedCurve = algorithm === 'ECDSA_P384' ? 'P-384' : 'P-256';
        const coordBytes = algorithm === 'ECDSA_P384' ? 48 : 32;
        const hashName =
          options?.hashAlgorithm || (algorithm === 'ECDSA_P384' ? 'SHA-384' : 'SHA-256');
        const key = await crypto.subtle.importKey(
          'spki',
          new Uint8Array(spkiBytes),
          { name: 'ECDSA', namedCurve },
          false,
          ['verify'],
        );
        const p1363Sig = sigBuf[0] === 0x30 ? ecdsaDerToP1363(sigBuf, coordBytes) : sigBuf;
        return await crypto.subtle.verify(
          { name: 'ECDSA', hash: hashName },
          key,
          new Uint8Array(p1363Sig),
          dataBuf,
        );
      }

      if (algorithm === 'ML_DSA_44' || algorithm === 'ML_DSA_65' || algorithm === 'ML_DSA_87') {
        const probe = await this.probeNativeMlDsa(algorithm);
        if (!probe.supported) return false;
        const webCryptoName = ALGORITHM_REGISTRY[algorithm].webCryptoAlgorithm!;
        let key: CryptoKey;
        try {
          key = await crypto.subtle.importKey(
            'spki',
            new Uint8Array(spkiBytes),
            { name: webCryptoName } as any,
            false,
            ['verify'],
          );
        } catch {
          const decoded = decodeSpkiPublicKey(spkiBytes);
          key = await crypto.subtle.importKey(
            'raw' as any,
            new Uint8Array(decoded.rawPublicKey),
            { name: webCryptoName } as any,
            false,
            ['verify'],
          );
        }
        return await crypto.subtle.verify(
          { name: webCryptoName, context: options?.context } as any,
          key,
          sigBuf,
          dataBuf,
        );
      }

      return false;
    } catch {
      return false;
    }
  }

  private ensureDerBytes(input: Uint8Array): Uint8Array {
    if (input.length > 10 && input[0] === 0x2d && input[1] === 0x2d) {
      return pemToDer(new TextDecoder().decode(input));
    }
    return input;
  }

  private ensureRsaPkcs8(rawInput: Uint8Array, derBytes: Uint8Array): Uint8Array {
    const isPkcs1Pem =
      rawInput.length > 20 &&
      new TextDecoder().decode(rawInput.subarray(0, 32)).includes('RSA PRIVATE KEY');
    let looksLikePkcs1 = isPkcs1Pem;
    if (!looksLikePkcs1 && derBytes[0] === 0x30) {
      const lenByte = derBytes[1]!;
      const hdrLen = (lenByte & 0x80) === 0 ? 2 : 2 + (lenByte & 0x7f);
      if (
        derBytes[hdrLen] === 0x02 &&
        derBytes[hdrLen + 1] === 0x01 &&
        derBytes[hdrLen + 2] === 0x00 &&
        derBytes[hdrLen + 3] === 0x02
      ) {
        looksLikePkcs1 = true;
      }
    }
    if (!looksLikePkcs1) return derBytes;
    return derSequence(
      derInteger(0),
      derSequence(oidToDer('1.2.840.113549.1.1.1'), derNull()),
      derOctetString(derBytes),
    );
  }
}

export function clearWebCryptoProbeCache(): void {
  probeCache.clear();
}

export function pemOrBase64ToBytes(val: string): Uint8Array {
  if (val.includes('-----BEGIN')) {
    return pemToDer(val);
  }
  return base64ToBytes(val);
}
