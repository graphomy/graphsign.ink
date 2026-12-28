import { describe, it, expect } from 'vitest';
import { CryptoRegistry } from './registry.js';
import { ALGORITHM_REGISTRY } from './oids.js';
import {
  derInteger,
  derSequence,
  derTag,
  derToPem,
  encodeAlgorithmIdentifier,
  pemToDer,
} from './asn1.js';
import { KeyCustodyService } from '../services/key-custody-service.js';

describe('Modular PQC Cryptographic Core (FIPS 204 ML-DSA & Legacy Compatibility)', () => {
  const registry = new CryptoRegistry();
  const keyCustody = new KeyCustodyService(registry);

  it('probes runtime WebCrypto ML-DSA support and exposes fallback provider metadata', async () => {
    const caps = await keyCustody.probeRuntimeCapabilities();
    expect(caps.supportedAlgorithms).toContain('ML_DSA_65');
    expect(caps.supportedAlgorithms).toContain('ML_DSA_44');
    expect(caps.supportedAlgorithms).toContain('ML_DSA_87');
    expect(caps.supportedAlgorithms).toContain('SLH_DSA_SHA2_256F');
    expect(caps.supportedAlgorithms).toContain('RSA_2048');
    expect(['webcrypto', 'noble-pqc']).toContain(caps.activeMlDsaProvider);
  });

  it.each(['ML_DSA_44', 'ML_DSA_65', 'ML_DSA_87', 'RSA_2048', 'ECDSA_P256'] as const)(
    'generates keypair, signs, verifies, exports/imports public key for %s',
    async (alg) => {
      const kp = await keyCustody.generateKeyPair(alg, { keyVersion: 1 });
      expect(kp.algorithm).toBe(alg);
      expect(kp.keyVersion).toBe(1);
      expect(kp.publicKeyPem).toContain('-----BEGIN PUBLIC KEY-----');
      expect(kp.privateKeyPem).toContain('-----BEGIN PRIVATE KEY-----');

      const imported = await keyCustody.importPublicKey(kp.publicKeyPem);
      expect(imported.algorithm).toBe(alg);
      expect(imported.fingerprint).toBe(kp.fingerprint);
      expect(keyCustody.identifyAlgorithm(kp.publicKeyPem)).toBe(alg);

      const message = new TextEncoder().encode(`Document payload for ${alg}`);
      const sig = await keyCustody.signBytes(alg, kp.privateKeyPem, message);

      if (ALGORITHM_REGISTRY[alg].expectedSignatureBytes) {
        expect(sig.length).toBe(ALGORITHM_REGISTRY[alg].expectedSignatureBytes);
      }

      const valid = await keyCustody.verifyBytes(kp.publicKeyPem, alg, message, sig);
      expect(valid).toBe(true);
    },
  );

  it('rejects invalid ML-DSA-65 signature bytes', async () => {
    const kp = await keyCustody.generateKeyPair('ML_DSA_65');
    const msg = new TextEncoder().encode('Authentic agreement bytes');
    const sig = await keyCustody.signBytes('ML_DSA_65', kp.privateKeyPem, msg);

    const corrupted = new Uint8Array(sig);
    corrupted[10] = corrupted[10]! ^ 0xff;

    const ok = await keyCustody.verifyBytes(kp.publicKeyPem, 'ML_DSA_65', msg, corrupted);
    expect(ok).toBe(false);
  });

  it('rejects modified document digest/payload for ML-DSA-65', async () => {
    const kp = await keyCustody.generateKeyPair('ML_DSA_65');
    const original = new TextEncoder().encode('Contract version 1.0');
    const modified = new TextEncoder().encode('Contract version 1.1');
    const sig = await keyCustody.signBytes('ML_DSA_65', kp.privateKeyPem, original);

    const ok = await keyCustody.verifyBytes(kp.publicKeyPem, 'ML_DSA_65', modified, sig);
    expect(ok).toBe(false);
  });

  it('rejects incorrect ML-DSA-65 public key', async () => {
    const signer = await keyCustody.generateKeyPair('ML_DSA_65');
    const wrong = await keyCustody.generateKeyPair('ML_DSA_65');
    const msg = new TextEncoder().encode('Signed under signer key');
    const sig = await keyCustody.signBytes('ML_DSA_65', signer.privateKeyPem, msg);

    const ok = await keyCustody.verifyBytes(wrong.publicKeyPem, 'ML_DSA_65', msg, sig);
    expect(ok).toBe(false);
  });

  it('rejects algorithm mismatch between key and verification call', async () => {
    const kp = await keyCustody.generateKeyPair('ML_DSA_65');
    const msg = new TextEncoder().encode('Cross-algorithm test');
    const sig = await keyCustody.signBytes('ML_DSA_65', kp.privateKeyPem, msg);

    const ok = await registry.verify('ML_DSA_87', pemToDer(kp.publicKeyPem), msg, sig);
    expect(ok).toBe(false);

    const okRsa = await registry.verify('RSA_2048', pemToDer(kp.publicKeyPem), msg, sig);
    expect(okRsa).toBe(false);
  });

  it('supports SLH-DSA-SHA2-256f future-ready signature round-trip', async () => {
    const kp = await keyCustody.generateKeyPair('SLH_DSA_SHA2_256F');
    const msg = new TextEncoder().encode('Stateless hash-based signature');
    const sig = await keyCustody.signBytes('SLH_DSA_SHA2_256F', kp.privateKeyPem, msg);
    expect(sig.length).toBe(49856);
    expect(await keyCustody.verifyBytes(kp.publicKeyPem, 'SLH_DSA_SHA2_256F', msg, sig)).toBe(true);
  }, 15000);

  it('decodes RFC 9881 [0] seed (34-byte) PKCS#8 ML-DSA-65 private keys across providers', async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const seedTagged = derTag(0x80, seed);
    const pkcs8SeedDer = derSequence(
      derInteger(0),
      encodeAlgorithmIdentifier('ML_DSA_65'),
      derTag(0x04, seedTagged),
    );
    const privPem = derToPem(pkcs8SeedDer, 'PRIVATE KEY');
    const pubPem = keyCustody.derivePublicKeyPem('ML_DSA_65', privPem);
    const msg = new TextEncoder().encode('RFC 9881 [0] seed test payload');
    const sig = await keyCustody.signBytes('ML_DSA_65', privPem, msg);
    expect(await keyCustody.verifyBytes(pubPem, 'ML_DSA_65', msg, sig)).toBe(true);
  });
});
