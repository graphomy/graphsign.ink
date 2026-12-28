import { base64ToBytes, bytesToBase64 } from './asn1.js';

export interface EncryptedKeyEnvelope {
  v: 1;
  alg: 'AES-256-GCM';
  kdf: 'HKDF-SHA256';
  iv: string;
  ciphertext: string;
  keyVersion: number;
}

export interface KeyEncryptionContext {
  organisationId: string;
  keyId: string;
  algorithm: string;
  keyVersion: number;
}

const DEV_TEST_FALLBACK_MASTER =
  'graphsign-nonprod-ephemeral-kek-minimum-32-chars-do-not-use-in-prod';

/**
 * Resolves the Key Encryption Key (KEK) from Worker environment/process.env.
 * Fails closed in production if missing or weak (< 32 characters).
 */
export function resolveMasterKey(explicitMasterKey?: string): string {
  const configured =
    explicitMasterKey ||
    (typeof process !== 'undefined' ? process.env?.KEY_CUSTODY_MASTER_KEY : undefined) ||
    (typeof process !== 'undefined' ? process.env?.JWT_SECRET : undefined);

  const isProd = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';

  if (configured && configured.length >= 32) {
    return configured;
  }

  if (isProd) {
    throw new Error(
      'FATAL: KEY_CUSTODY_MASTER_KEY (min 32 chars) must be configured in production for private key encryption.',
    );
  }

  return DEV_TEST_FALLBACK_MASTER;
}

async function deriveTenantAesKey(
  masterKey: string,
  ctx: KeyEncryptionContext,
  usage: Array<'encrypt' | 'decrypt'>,
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(masterKey),
    'HKDF',
    false,
    ['deriveKey'],
  );

  const salt = new TextEncoder().encode(`graphsign:key-custody:v1:${ctx.organisationId}`);
  const info = new TextEncoder().encode(`${ctx.keyId}:${ctx.algorithm}:v${ctx.keyVersion}`);

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info,
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    usage,
  );
}

function buildAad(ctx: KeyEncryptionContext): Uint8Array {
  return new TextEncoder().encode(
    `${ctx.organisationId}|${ctx.keyId}|${ctx.algorithm}|v${ctx.keyVersion}`,
  );
}

/**
 * Encrypts a private key (PKCS#8 DER or PEM) with AES-256-GCM + tenant-bound HKDF + AAD.
 * Guarantees private keys are never stored in plaintext in Neon PostgreSQL.
 */
export async function encryptPrivateKey(
  plaintextPrivateKey: string | Uint8Array,
  ctx: KeyEncryptionContext,
  masterKey?: string,
): Promise<string> {
  const kek = resolveMasterKey(masterKey);
  const aesKey = await deriveTenantAesKey(kek, ctx, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plainBytes =
    typeof plaintextPrivateKey === 'string'
      ? new TextEncoder().encode(plaintextPrivateKey)
      : new Uint8Array(plaintextPrivateKey);

  const encrypted = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: new Uint8Array(iv),
      additionalData: new Uint8Array(buildAad(ctx)),
    },
    aesKey,
    plainBytes,
  );

  const envelope: EncryptedKeyEnvelope = {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: 'HKDF-SHA256',
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
    keyVersion: ctx.keyVersion,
  };

  return JSON.stringify(envelope);
}

/**
 * Decrypts an envelope-encrypted private key bound to tenant, keyId, algorithm, and version.
 */
export async function decryptPrivateKey(
  serializedEnvelope: string,
  ctx: KeyEncryptionContext,
  masterKey?: string,
): Promise<string> {
  const envelope = JSON.parse(serializedEnvelope) as EncryptedKeyEnvelope;
  if (!envelope || envelope.v !== 1 || envelope.alg !== 'AES-256-GCM') {
    throw new Error('Unsupported encrypted key envelope format.');
  }

  const kek = resolveMasterKey(masterKey);
  const aesKey = await deriveTenantAesKey(kek, ctx, ['decrypt']);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);

  const plainBuffer = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: new Uint8Array(iv),
      additionalData: new Uint8Array(buildAad(ctx)),
    },
    aesKey,
    new Uint8Array(ciphertext),
  );

  return new TextDecoder().decode(plainBuffer);
}
