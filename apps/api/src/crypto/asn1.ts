import { CMS_OIDS, EC_CURVE_OIDS, HASH_OIDS, OID_TO_ALGORITHM, OID_TO_HASH } from './oids.js';
import type { HashAlgorithmName, SigningAlgorithm } from './types.js';

export interface DerNode {
  tag: number;
  tagClass: number;
  constructed: boolean;
  headerLength: number;
  length: number;
  start: number;
  end: number;
  raw: Uint8Array;
  value: Uint8Array;
  children: DerNode[];
}

export function concatUint8Arrays(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function derToPem(der: Uint8Array, label: string): string {
  const b64 = bytesToBase64(der);
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

export function pemToDer(pem: string): Uint8Array {
  const clean = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  return base64ToBytes(clean);
}

export function extractAllPemCertificates(pemBundle: string): Uint8Array[] {
  const matches = pemBundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!matches) return [];
  return matches.map((m) => pemToDer(m));
}

function encodeDerLength(len: number): Uint8Array {
  if (len < 128) {
    return new Uint8Array([len]);
  }
  const bytes: number[] = [];
  let tmp = len;
  while (tmp > 0) {
    bytes.unshift(tmp & 0xff);
    tmp >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

export function derTag(tagByte: number, content: Uint8Array): Uint8Array {
  const lenBytes = encodeDerLength(content.length);
  const out = new Uint8Array(1 + lenBytes.length + content.length);
  out[0] = tagByte;
  out.set(lenBytes, 1);
  out.set(content, 1 + lenBytes.length);
  return out;
}

export function derSequence(...items: Uint8Array[]): Uint8Array {
  return derTag(0x30, concatUint8Arrays(...items));
}

export function derSet(...items: Uint8Array[]): Uint8Array {
  // DER SET OF sorts components lexicographically by encoded bytes
  const sorted = [...items].sort((a, b) => {
    const min = Math.min(a.length, b.length);
    for (let i = 0; i < min; i++) {
      if (a[i] !== b[i]) return a[i]! - b[i]!;
    }
    return a.length - b.length;
  });
  return derTag(0x31, concatUint8Arrays(...sorted));
}

export function derOctetString(bytes: Uint8Array): Uint8Array {
  return derTag(0x04, bytes);
}

export function derBitString(bytes: Uint8Array, unusedBits = 0): Uint8Array {
  const content = new Uint8Array(1 + bytes.length);
  content[0] = unusedBits;
  content.set(bytes, 1);
  return derTag(0x03, content);
}

export function derNull(): Uint8Array {
  return new Uint8Array([0x05, 0x00]);
}

export function derIntegerBytes(rawBytes: Uint8Array): Uint8Array {
  let start = 0;
  while (
    start < rawBytes.length - 1 &&
    rawBytes[start] === 0 &&
    (rawBytes[start + 1]! & 0x80) === 0
  ) {
    start++;
  }
  let trimmed = rawBytes.subarray(start);
  if (trimmed.length === 0) {
    trimmed = new Uint8Array([0]);
  }
  if ((trimmed[0]! & 0x80) !== 0) {
    const prefixed = new Uint8Array(trimmed.length + 1);
    prefixed[0] = 0;
    prefixed.set(trimmed, 1);
    trimmed = prefixed;
  }
  return derTag(0x02, trimmed);
}

export function derInteger(val: number): Uint8Array {
  if (val === 0) return new Uint8Array([0x02, 0x01, 0x00]);
  const bytes: number[] = [];
  let tmp = val;
  while (tmp > 0) {
    bytes.unshift(tmp & 0xff);
    tmp = Math.floor(tmp / 256);
  }
  return derIntegerBytes(new Uint8Array(bytes));
}

export function oidToDer(oid: string): Uint8Array {
  const parts = oid.split('.').map((p) => parseInt(p, 10));
  if (parts.length < 2 || parts.some(Number.isNaN)) {
    throw new Error(`Invalid OID: ${oid}`);
  }
  const encoded: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    if (val === 0) {
      encoded.push(0);
      continue;
    }
    const sub: number[] = [];
    while (val > 0) {
      sub.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < sub.length - 1; j++) {
      sub[j] = sub[j]! | 0x80;
    }
    encoded.push(...sub);
  }
  return derTag(0x06, new Uint8Array(encoded));
}

export function derToOid(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const first = bytes[0]!;
  const parts: number[] = [Math.floor(first / 40), first % 40];
  let value = 0;
  for (let i = 1; i < bytes.length; i++) {
    const b = bytes[i]!;
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

export function derUtf8String(str: string): Uint8Array {
  return derTag(0x0c, new TextEncoder().encode(str));
}

export function derPrintableString(str: string): Uint8Array {
  return derTag(0x13, new TextEncoder().encode(str));
}

export function derIa5String(str: string): Uint8Array {
  return derTag(0x16, new TextEncoder().encode(str));
}

export function derUtcTime(date: Date): Uint8Array {
  const pad = (n: number) => n.toString().padStart(2, '0');
  const yr = date.getUTCFullYear() % 100;
  const formatted = `${pad(yr)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, new TextEncoder().encode(formatted));
}

export function derGeneralizedTime(date: Date): Uint8Array {
  const pad = (n: number) => n.toString().padStart(2, '0');
  const formatted = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x18, new TextEncoder().encode(formatted));
}

export function derX509Time(date: Date): Uint8Array {
  return date.getUTCFullYear() >= 2050 ? derGeneralizedTime(date) : derUtcTime(date);
}

export function derContextSpecific(
  tagNumber: number,
  content: Uint8Array,
  constructed = true,
): Uint8Array {
  const tagByte = (constructed ? 0xa0 : 0x80) | (tagNumber & 0x1f);
  return derTag(tagByte, content);
}

export function parseDer(bytes: Uint8Array, offset = 0): DerNode {
  if (offset >= bytes.length) {
    throw new Error('Unexpected end of DER input');
  }
  const tagByte = bytes[offset]!;
  const tagClass = (tagByte >> 6) & 0x03;
  const constructed = (tagByte & 0x20) !== 0;
  const tag = tagByte & 0x1f;

  if (offset + 1 >= bytes.length) {
    throw new Error('Truncated DER length');
  }
  const lenFirst = bytes[offset + 1]!;
  let length = 0;
  let headerLength = 2;

  if ((lenFirst & 0x80) === 0) {
    length = lenFirst;
  } else {
    const numOctets = lenFirst & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > bytes.length) {
      throw new Error('Invalid or unsupported DER length encoding');
    }
    for (let i = 0; i < numOctets; i++) {
      length = (length << 8) | bytes[offset + 2 + i]!;
    }
    headerLength = 2 + numOctets;
  }

  const valueStart = offset + headerLength;
  const end = valueStart + length;
  if (end > bytes.length) {
    throw new Error(`DER node exceeds buffer bounds (end=${end}, len=${bytes.length})`);
  }

  const raw = bytes.subarray(offset, end);
  const value = bytes.subarray(valueStart, end);
  const children: DerNode[] = [];

  if (constructed) {
    let cursor = valueStart;
    while (cursor < end) {
      const child = parseDer(bytes, cursor);
      children.push(child);
      cursor = child.end;
    }
  }

  return {
    tag,
    tagClass,
    constructed,
    headerLength,
    length,
    start: offset,
    end,
    raw,
    value,
    children,
  };
}

export function parseDerTime(node: DerNode): Date {
  const str = new TextDecoder('ascii').decode(node.value).trim();
  if (node.tag === 0x17) {
    // YYMMDDHHMMSSZ
    const yy = parseInt(str.slice(0, 2), 10);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    const month = parseInt(str.slice(2, 4), 10) - 1;
    const day = parseInt(str.slice(4, 6), 10);
    const hour = parseInt(str.slice(6, 8), 10);
    const min = parseInt(str.slice(8, 10), 10);
    const sec = parseInt(str.slice(10, 12), 10) || 0;
    return new Date(Date.UTC(year, month, day, hour, min, sec));
  }
  // GeneralizedTime: YYYYMMDDHHMMSS(.sss)Z
  const year = parseInt(str.slice(0, 4), 10);
  const month = parseInt(str.slice(4, 6), 10) - 1;
  const day = parseInt(str.slice(6, 8), 10);
  const hour = parseInt(str.slice(8, 10), 10);
  const min = parseInt(str.slice(10, 12), 10);
  const sec = parseInt(str.slice(12, 14), 10) || 0;
  return new Date(Date.UTC(year, month, day, hour, min, sec));
}

export function encodeAlgorithmIdentifier(algorithm: SigningAlgorithm): Uint8Array {
  if (algorithm === 'RSA_2048' || algorithm === 'RSA_4096') {
    return derSequence(oidToDer('1.2.840.113549.1.1.11'), derNull());
  }
  if (algorithm === 'ECDSA_P256') {
    return derSequence(oidToDer('1.2.840.10045.4.3.2'));
  }
  if (algorithm === 'ECDSA_P384') {
    return derSequence(oidToDer('1.2.840.10045.4.3.3'));
  }
  const oidMap: Record<string, string> = {
    ML_DSA_44: '2.16.840.1.101.3.4.3.17',
    ML_DSA_65: '2.16.840.1.101.3.4.3.18',
    ML_DSA_87: '2.16.840.1.101.3.4.3.19',
    SLH_DSA_SHA2_128F: '2.16.840.1.101.3.4.3.21',
    SLH_DSA_SHA2_256S: '2.16.840.1.101.3.4.3.24',
    SLH_DSA_SHA2_256F: '2.16.840.1.101.3.4.3.25',
  };
  const oid = oidMap[algorithm];
  if (!oid) throw new Error(`Unsupported signing algorithm OID: ${algorithm}`);
  // Per RFC 9881 / RFC 9882, ML-DSA / SLH-DSA AlgorithmIdentifier MUST omit parameters
  return derSequence(oidToDer(oid));
}

export function encodeSpkiAlgorithmIdentifier(algorithm: SigningAlgorithm): Uint8Array {
  if (algorithm === 'RSA_2048' || algorithm === 'RSA_4096') {
    return derSequence(oidToDer('1.2.840.113549.1.1.1'), derNull());
  }
  if (algorithm === 'ECDSA_P256' || algorithm === 'ECDSA_P384') {
    return derSequence(oidToDer('1.2.840.10045.2.1'), oidToDer(EC_CURVE_OIDS[algorithm]));
  }
  return encodeAlgorithmIdentifier(algorithm);
}

/**
 * Encodes raw public key bytes into SubjectPublicKeyInfo (SPKI) DER.
 * Note: RSA and ECDSA WebCrypto already export full SPKI DER; PQC raw keys are wrapped here.
 */
export function encodePqcSpkiPublicKey(
  algorithm: SigningAlgorithm,
  rawPublicKey: Uint8Array,
): Uint8Array {
  return derSequence(encodeSpkiAlgorithmIdentifier(algorithm), derBitString(rawPublicKey, 0));
}

/**
 * Encodes raw PQC private key bytes into PKCS#8 PrivateKeyInfo DER.
 */
export function encodePqcPkcs8PrivateKey(
  algorithm: SigningAlgorithm,
  rawPrivateKey: Uint8Array,
): Uint8Array {
  return derSequence(
    derInteger(0),
    encodeSpkiAlgorithmIdentifier(algorithm),
    derOctetString(rawPrivateKey),
  );
}

export function decodeSpkiPublicKey(spkiDer: Uint8Array): {
  algorithm: SigningAlgorithm;
  rawPublicKey: Uint8Array;
  spkiDer: Uint8Array;
} {
  const root = parseDer(spkiDer);
  const algSeq = root.children[0];
  const bitStr = root.children[1];
  if (!algSeq || !bitStr || algSeq.children.length === 0) {
    throw new Error('Malformed SubjectPublicKeyInfo DER');
  }
  const algOid = derToOid(algSeq.children[0]!.value);
  const rawBitBytes = bitStr.value.subarray(1); // skip unused bits octet

  let algorithm: SigningAlgorithm;
  if (algOid === '1.2.840.113549.1.1.1') {
    // Determine RSA_2048 vs RSA_4096 from modulus length
    const rsaPub = parseDer(rawBitBytes);
    const modLen = rsaPub.children[0]?.value.length || 256;
    algorithm = modLen > 384 ? 'RSA_4096' : 'RSA_2048';
  } else if (algOid === '1.2.840.10045.2.1') {
    const curveOid = algSeq.children[1] ? derToOid(algSeq.children[1].value) : '';
    algorithm = curveOid === EC_CURVE_OIDS.ECDSA_P384 ? 'ECDSA_P384' : 'ECDSA_P256';
  } else {
    const mapped = OID_TO_ALGORITHM[algOid];
    if (!mapped) throw new Error(`Unsupported SPKI algorithm OID: ${algOid}`);
    algorithm = mapped;
  }

  return {
    algorithm,
    rawPublicKey:
      algorithm.startsWith('ML_DSA') || algorithm.startsWith('SLH_DSA') ? rawBitBytes : spkiDer,
    spkiDer,
  };
}

export function decodePkcs8PrivateKey(pkcs8Der: Uint8Array): {
  algorithm: SigningAlgorithm;
  rawPrivateKey: Uint8Array;
  pkcs8Der: Uint8Array;
} {
  const root = parseDer(pkcs8Der);
  const algSeq = root.children[1];
  const keyOctet = root.children[2];
  if (!algSeq || !keyOctet || algSeq.children.length === 0) {
    throw new Error('Malformed PKCS#8 PrivateKeyInfo DER');
  }
  const algOid = derToOid(algSeq.children[0]!.value);
  if (algOid === '1.2.840.113549.1.1.1') {
    return {
      algorithm: keyOctet.value.length > 1800 ? 'RSA_4096' : 'RSA_2048',
      rawPrivateKey: pkcs8Der,
      pkcs8Der,
    };
  }
  if (algOid === '1.2.840.10045.2.1') {
    const curveOid = algSeq.children[1] ? derToOid(algSeq.children[1].value) : '';
    return {
      algorithm: curveOid === EC_CURVE_OIDS.ECDSA_P384 ? 'ECDSA_P384' : 'ECDSA_P256',
      rawPrivateKey: pkcs8Der,
      pkcs8Der,
    };
  }
  const mapped = OID_TO_ALGORITHM[algOid];
  if (!mapped) throw new Error(`Unsupported PKCS#8 algorithm OID: ${algOid}`);

  // RFC 9881 PQC PrivateKey inside PKCS#8 OCTET STRING may be:
  // - Raw seed (32 bytes) or expanded secret key
  // - [0] IMPLICIT OCTET STRING seed (0x80 0x20 <32-byte seed>)
  // - OCTET STRING seed (0x04 0x20 <32-byte seed>)
  // - SEQUENCE { seed OCTET STRING, expandedKey OCTET STRING }
  let rawPrivateKey = keyOctet.value;
  if (rawPrivateKey.length >= 2) {
    const firstTag = rawPrivateKey[0];
    if (firstTag === 0x80 || firstTag === 0x04) {
      try {
        const inner = parseDer(rawPrivateKey, 0);
        if (inner.end === rawPrivateKey.length) {
          rawPrivateKey = inner.value;
        }
      } catch {
        // Keep original bytes if not DER-wrapped
      }
    } else if (firstTag === 0x30) {
      try {
        const seq = parseDer(rawPrivateKey, 0);
        if (seq.children.length >= 2 && seq.children[1]?.value?.length) {
          rawPrivateKey = seq.children[1].value;
        } else if (seq.children[0]?.value?.length) {
          rawPrivateKey = seq.children[0].value;
        }
      } catch {
        // Keep original bytes
      }
    }
  }

  return {
    algorithm: mapped,
    rawPrivateKey,
    pkcs8Der,
  };
}

export function ecdsaP1363ToDer(sig: Uint8Array): Uint8Array {
  const half = sig.length / 2;
  return derSequence(derIntegerBytes(sig.subarray(0, half)), derIntegerBytes(sig.subarray(half)));
}

export function ecdsaDerToP1363(derSig: Uint8Array, coordBytes: number): Uint8Array {
  const seq = parseDer(derSig);
  if (seq.children.length !== 2) return derSig;
  const rRaw = seq.children[0]!.value;
  const sRaw = seq.children[1]!.value;
  const out = new Uint8Array(coordBytes * 2);
  const rTrim = rRaw.length > coordBytes ? rRaw.subarray(rRaw.length - coordBytes) : rRaw;
  const sTrim = sRaw.length > coordBytes ? sRaw.subarray(sRaw.length - coordBytes) : sRaw;
  out.set(rTrim, coordBytes - rTrim.length);
  out.set(sTrim, coordBytes * 2 - sTrim.length);
  return out;
}

export interface X509NameParts {
  commonName: string;
  organization?: string;
  organizationUnit?: string;
  locality?: string;
  state?: string;
  country?: string;
  email?: string;
}

export function encodeX509Name(parts: X509NameParts): Uint8Array {
  const rdns: Uint8Array[] = [];
  const pushRdn = (oid: string, value: string, printable = false) => {
    const valNode = printable ? derPrintableString(value) : derUtf8String(value);
    rdns.push(derSet(derSequence(oidToDer(oid), valNode)));
  };
  if (parts.country) pushRdn(CMS_OIDS.COUNTRY, parts.country, true);
  if (parts.state) pushRdn(CMS_OIDS.STATE, parts.state);
  if (parts.locality) pushRdn(CMS_OIDS.LOCALITY, parts.locality);
  if (parts.organization) pushRdn(CMS_OIDS.ORGANIZATION, parts.organization);
  if (parts.organizationUnit) pushRdn(CMS_OIDS.ORG_UNIT, parts.organizationUnit);
  pushRdn(CMS_OIDS.CN, parts.commonName);
  if (parts.email) pushRdn(CMS_OIDS.EMAIL_ADDRESS, parts.email);
  return derSequence(...rdns);
}

export function parseX509NameToString(nameNode: DerNode): string {
  const parts: string[] = [];
  const oidLabel: Record<string, string> = {
    [CMS_OIDS.CN]: 'CN',
    [CMS_OIDS.ORGANIZATION]: 'O',
    [CMS_OIDS.ORG_UNIT]: 'OU',
    [CMS_OIDS.LOCALITY]: 'L',
    [CMS_OIDS.STATE]: 'ST',
    [CMS_OIDS.COUNTRY]: 'C',
    [CMS_OIDS.EMAIL_ADDRESS]: 'EMAIL',
  };
  for (const rdnSet of nameNode.children) {
    for (const atvSeq of rdnSet.children) {
      if (atvSeq.children.length >= 2) {
        const oid = derToOid(atvSeq.children[0]!.value);
        const label = oidLabel[oid] || oid;
        const val = new TextDecoder('utf-8').decode(atvSeq.children[1]!.value);
        parts.push(`${label}=${val}`);
      }
    }
  }
  return parts.join(', ');
}

/**
 * Builds an X.509 v3 TBSCertificate DER structure ready to be signed by any algorithm.
 */
export function buildX509TbsCertificate(options: {
  serialNumberBytes: Uint8Array;
  signatureAlgorithm: SigningAlgorithm;
  subject: X509NameParts;
  issuer?: X509NameParts;
  validFrom: Date;
  validTo: Date;
  spkiDer: Uint8Array;
  isCa?: boolean;
}): Uint8Array {
  const version = derContextSpecific(0, derInteger(2)); // v3 = 2
  const serial = derIntegerBytes(options.serialNumberBytes);
  const sigAlg = encodeAlgorithmIdentifier(options.signatureAlgorithm);
  const issuerName = encodeX509Name(options.issuer || options.subject);
  const validity = derSequence(derX509Time(options.validFrom), derX509Time(options.validTo));
  const subjectName = encodeX509Name(options.subject);

  // BasicConstraints + KeyUsage extensions
  const basicConstraints = derSequence(
    oidToDer(CMS_OIDS.BASIC_CONSTRAINTS),
    new Uint8Array([0x01, 0x01, 0xff]), // critical TRUE
    derOctetString(options.isCa ? derSequence(new Uint8Array([0x01, 0x01, 0xff])) : derSequence()),
  );
  // KeyUsage: digitalSignature (bit 0) + nonRepudiation/contentCommitment (bit 1) (+ keyCertSign bit 5 if CA)
  const keyUsageByte = options.isCa ? 0xc4 : 0xc0;
  const keyUsage = derSequence(
    oidToDer(CMS_OIDS.KEY_USAGE),
    new Uint8Array([0x01, 0x01, 0xff]), // critical TRUE
    derOctetString(derBitString(new Uint8Array([keyUsageByte]), options.isCa ? 1 : 6)),
  );
  const extensions = derContextSpecific(3, derSequence(basicConstraints, keyUsage));

  return derSequence(
    version,
    serial,
    sigAlg,
    issuerName,
    validity,
    subjectName,
    options.spkiDer,
    extensions,
  );
}

export function finalizeX509Certificate(
  tbsDer: Uint8Array,
  signatureAlgorithm: SigningAlgorithm,
  signatureBytes: Uint8Array,
): Uint8Array {
  return derSequence(
    tbsDer,
    encodeAlgorithmIdentifier(signatureAlgorithm),
    derBitString(signatureBytes, 0),
  );
}

export interface ParsedX509Certificate {
  rawDer: Uint8Array;
  tbsRaw: Uint8Array;
  serialNumber: string;
  signatureAlgorithmOid: string;
  signatureAlgorithm: SigningAlgorithm | null;
  signatureBytes: Uint8Array;
  issuerDn: string;
  subjectDn: string;
  validFrom: Date;
  validTo: Date;
  spkiDer: Uint8Array;
  publicKeyAlgorithm: SigningAlgorithm;
  rawPublicKey: Uint8Array;
}

export function parseX509CertificateDer(certDer: Uint8Array): ParsedX509Certificate {
  const root = parseDer(certDer);
  const tbs = root.children[0];
  const sigAlgNode = root.children[1];
  const sigBitStr = root.children[2];
  if (!tbs || !sigAlgNode || !sigBitStr) {
    throw new Error('Malformed X.509 certificate DER');
  }

  let idx = 0;
  if (tbs.children[0]?.tagClass === 2 && tbs.children[0]?.tag === 0) {
    idx = 1; // skip explicit [0] version
  }
  const serialNode = tbs.children[idx++]!;
  const issuerNode = tbs.children[idx + 1]!;
  const validityNode = tbs.children[idx + 2]!;
  const subjectNode = tbs.children[idx + 3]!;
  const spkiNode = tbs.children[idx + 4]!;

  const sigAlgOid = derToOid(sigAlgNode.children[0]!.value);
  const signatureAlgorithm = OID_TO_ALGORITHM[sigAlgOid] || null;
  const signatureBytes = sigBitStr.value.subarray(1);

  const validFrom = parseDerTime(validityNode.children[0]!);
  const validTo = parseDerTime(validityNode.children[1]!);

  const spkiDecoded = decodeSpkiPublicKey(spkiNode.raw);

  return {
    rawDer: root.raw,
    tbsRaw: tbs.raw,
    serialNumber: bytesToHex(serialNode.value),
    signatureAlgorithmOid: sigAlgOid,
    signatureAlgorithm,
    signatureBytes,
    issuerDn: parseX509NameToString(issuerNode),
    subjectDn: parseX509NameToString(subjectNode),
    validFrom,
    validTo,
    spkiDer: spkiNode.raw,
    publicKeyAlgorithm: spkiDecoded.algorithm,
    rawPublicKey: spkiDecoded.rawPublicKey,
  };
}

/**
 * Builds SignedAttributes DER (both [0] IMPLICIT for SignerInfo and 0x31 SET for signing).
 */
export function buildCmsSignedAttributes(options: {
  messageDigest: Uint8Array;
  signingTime: Date;
  certSha256?: Uint8Array;
}): {
  signedAttrsImplicitDer: Uint8Array;
  signedAttrsSetDer: Uint8Array;
} {
  const attrs: Uint8Array[] = [
    derSequence(oidToDer(CMS_OIDS.CONTENT_TYPE), derSet(oidToDer(CMS_OIDS.DATA))),
    derSequence(oidToDer(CMS_OIDS.SIGNING_TIME), derSet(derX509Time(options.signingTime))),
    derSequence(oidToDer(CMS_OIDS.MESSAGE_DIGEST), derSet(derOctetString(options.messageDigest))),
  ];

  if (options.certSha256) {
    const essCertIdV2 = derSequence(derOctetString(options.certSha256));
    const signingCertV2 = derSequence(derSequence(essCertIdV2));
    attrs.push(derSequence(oidToDer(CMS_OIDS.SIGNING_CERTIFICATE_V2), derSet(signingCertV2)));
  }

  const signedAttrsSetDer = derSet(...attrs);
  // Implicit [0] CONSTRUCTED (0xA0) carries identical content octets to SET (0x31)
  const signedAttrsImplicitDer = new Uint8Array(signedAttrsSetDer);
  signedAttrsImplicitDer[0] = 0xa0;

  return { signedAttrsImplicitDer, signedAttrsSetDer };
}

export function buildCmsSignedData(options: {
  digestAlgorithm: HashAlgorithmName;
  signatureAlgorithm: SigningAlgorithm;
  signerCertDer: Uint8Array;
  extraCertsDer?: Uint8Array[];
  signedAttrsImplicitDer: Uint8Array;
  signatureBytes: Uint8Array;
  timestampTokenDer?: Uint8Array | null;
}): Uint8Array {
  const parsedCert = parseX509CertificateDer(options.signerCertDer);
  const certTbs = parseDer(parsedCert.tbsRaw);
  let idx = certTbs.children[0]?.tagClass === 2 && certTbs.children[0]?.tag === 0 ? 1 : 0;
  const serialNode = certTbs.children[idx]!;
  const issuerNode = certTbs.children[idx + 2]!;

  const digestAlgId = derSequence(
    oidToDer(HASH_OIDS[options.digestAlgorithm]),
    ...(options.signatureAlgorithm.startsWith('RSA') ? [derNull()] : []),
  );
  const encapContentInfo = derSequence(oidToDer(CMS_OIDS.DATA));

  const certs = [options.signerCertDer, ...(options.extraCertsDer || [])];
  const certificatesField = derContextSpecific(0, concatUint8Arrays(...certs));

  const sid = derSequence(issuerNode.raw, serialNode.raw);
  const sigAlgId = encodeAlgorithmIdentifier(options.signatureAlgorithm);
  const sigOctet = derOctetString(options.signatureBytes);

  const signerInfoChildren: Uint8Array[] = [
    derInteger(1),
    sid,
    digestAlgId,
    options.signedAttrsImplicitDer,
    sigAlgId,
    sigOctet,
  ];

  if (options.timestampTokenDer && options.timestampTokenDer.length > 0) {
    // If a full TimeStampResp was supplied, extract its inner TimeStampToken (ContentInfo)
    let tsContentInfo = options.timestampTokenDer;
    try {
      const resp = parseDer(tsContentInfo);
      if (
        resp.children.length === 2 &&
        resp.children[0]?.tag === 0x10 &&
        resp.children[1]?.tag === 0x10
      ) {
        const firstOid = resp.children[0].children[0];
        if (firstOid && firstOid.tag === 0x02) {
          tsContentInfo = resp.children[1].raw;
        }
      }
    } catch {
      // Keep original bytes if already ContentInfo
    }

    const tsAttr = derSequence(oidToDer(CMS_OIDS.TIME_STAMP_TOKEN), derSet(tsContentInfo));
    signerInfoChildren.push(derContextSpecific(1, tsAttr));
  }

  const signerInfo = derSequence(...signerInfoChildren);
  const signedData = derSequence(
    derInteger(1),
    derSet(digestAlgId),
    encapContentInfo,
    certificatesField,
    derSet(signerInfo),
  );

  return derSequence(oidToDer(CMS_OIDS.SIGNED_DATA), derContextSpecific(0, signedData));
}

export interface ParsedCmsSignerInfo {
  digestAlgorithm: HashAlgorithmName;
  digestAlgorithmOid: string;
  signatureAlgorithmOid: string;
  signatureAlgorithm: SigningAlgorithm | null;
  signatureBytes: Uint8Array;
  signedAttrsSetDer: Uint8Array | null;
  messageDigest: Uint8Array | null;
  signingTime: Date | null;
  timestampTokenDer: Uint8Array | null;
}

export interface ParsedCmsSignedData {
  encapContentBytes: Uint8Array | null;
  certificates: ParsedX509Certificate[];
  signerInfos: ParsedCmsSignerInfo[];
}

export function parseCmsSignedData(cmsDer: Uint8Array): ParsedCmsSignedData {
  const root = parseDer(cmsDer);
  const contentTypeOid = derToOid(root.children[0]!.value);
  if (contentTypeOid !== CMS_OIDS.SIGNED_DATA) {
    throw new Error(`Expected CMS SignedData OID, got ${contentTypeOid}`);
  }
  const signedData = root.children[1]!.children[0]!;
  // SignedData: version, digestAlgorithms, encapContentInfo, [0] certificates?, [1] crls?, signerInfos
  let cursor = 2;
  const encapContentInfo = signedData.children[cursor++]!;
  let encapContentBytes: Uint8Array | null = null;
  if (encapContentInfo.children.length >= 2 && encapContentInfo.children[1]?.tagClass === 2) {
    const eContentNode = encapContentInfo.children[1].children[0];
    if (eContentNode) encapContentBytes = eContentNode.value;
  }

  const certificates: ParsedX509Certificate[] = [];
  while (cursor < signedData.children.length - 1) {
    const node = signedData.children[cursor++]!;
    if (node.tagClass === 2 && node.tag === 0) {
      for (const certNode of node.children) {
        try {
          certificates.push(parseX509CertificateDer(certNode.raw));
        } catch {
          // Skip malformed extra certs
        }
      }
    }
  }

  const signerInfosSet = signedData.children[signedData.children.length - 1]!;
  const signerInfos: ParsedCmsSignerInfo[] = [];

  for (const si of signerInfosSet.children) {
    let siIdx = 0;
    siIdx++; // version
    siIdx++; // sid
    const digestAlgNode = si.children[siIdx++]!;
    const digestAlgorithmOid = derToOid(digestAlgNode.children[0]!.value);
    const digestAlgorithm = OID_TO_HASH[digestAlgorithmOid] || 'SHA-256';

    let signedAttrsSetDer: Uint8Array | null = null;
    let messageDigest: Uint8Array | null = null;
    let signingTime: Date | null = null;

    if (si.children[siIdx]?.tagClass === 2 && si.children[siIdx]?.tag === 0) {
      const signedAttrsNode = si.children[siIdx++]!;
      const retagged = new Uint8Array(signedAttrsNode.raw);
      retagged[0] = 0x31; // SET tag required for signature calculation
      signedAttrsSetDer = retagged;

      for (const attr of signedAttrsNode.children) {
        const attrOid = derToOid(attr.children[0]!.value);
        const attrValSet = attr.children[1];
        if (!attrValSet || attrValSet.children.length === 0) continue;
        if (attrOid === CMS_OIDS.MESSAGE_DIGEST) {
          messageDigest = attrValSet.children[0]!.value;
        } else if (attrOid === CMS_OIDS.SIGNING_TIME) {
          try {
            signingTime = parseDerTime(attrValSet.children[0]!);
          } catch {
            // Ignore unparseable signing time
          }
        }
      }
    }

    const sigAlgNode = si.children[siIdx++]!;
    const signatureAlgorithmOid = derToOid(sigAlgNode.children[0]!.value);
    const signatureAlgorithm = OID_TO_ALGORITHM[signatureAlgorithmOid] || null;
    const signatureBytes = si.children[siIdx++]!.value;

    let timestampTokenDer: Uint8Array | null = null;
    if (
      siIdx < si.children.length &&
      si.children[siIdx]?.tagClass === 2 &&
      si.children[siIdx]?.tag === 1
    ) {
      const unsignedAttrs = si.children[siIdx]!;
      for (const attr of unsignedAttrs.children) {
        const attrOid = derToOid(attr.children[0]!.value);
        if (attrOid === CMS_OIDS.TIME_STAMP_TOKEN && attr.children[1]?.children[0]) {
          timestampTokenDer = attr.children[1].children[0].raw;
        }
      }
    }

    signerInfos.push({
      digestAlgorithm,
      digestAlgorithmOid,
      signatureAlgorithmOid,
      signatureAlgorithm,
      signatureBytes,
      signedAttrsSetDer,
      messageDigest,
      signingTime,
      timestampTokenDer,
    });
  }

  return {
    encapContentBytes,
    certificates,
    signerInfos,
  };
}

export interface ParsedTimeStampInfo {
  status: number;
  policyOid: string;
  hashAlgorithm: HashAlgorithmName;
  hashAlgorithmOid: string;
  hashedMessage: Uint8Array;
  serialNumber: string;
  genTime: Date;
  nonce?: string;
  tokenContentInfoDer: Uint8Array;
  cmsSignedData: ParsedCmsSignedData;
}

export function parseTimeStampResp(respOrTokenDer: Uint8Array): ParsedTimeStampInfo {
  const root = parseDer(respOrTokenDer);

  let status = 0;
  let tokenContentInfoDer: Uint8Array;

  // Distinguish TimeStampResp (starts with PKIStatusInfo SEQUENCE) vs TimeStampToken ContentInfo (starts with OID)
  if (root.children[0]?.tag === 0x10) {
    const pkiStatusInfo = root.children[0];
    const statusInt = pkiStatusInfo.children[0];
    status = statusInt?.value[0] ?? 2;
    if (status !== 0 && status !== 1) {
      throw new Error(`TSA rejected request with PKIStatus=${status}`);
    }
    if (!root.children[1]) {
      throw new Error('TSA response granted status without TimeStampToken');
    }
    tokenContentInfoDer = root.children[1].raw;
  } else {
    tokenContentInfoDer = root.raw;
  }

  const cms = parseCmsSignedData(tokenContentInfoDer);
  if (!cms.encapContentBytes) {
    throw new Error('TimeStampToken missing encapsulated TSTInfo');
  }

  const tstInfo = parseDer(cms.encapContentBytes);
  // TSTInfo ::= SEQUENCE { version, policy, messageImprint, serialNumber, genTime, accuracy?, ordering?, nonce?, ... }
  const policyOid = derToOid(tstInfo.children[1]!.value);
  const messageImprint = tstInfo.children[2]!;
  const hashAlgOid = derToOid(messageImprint.children[0]!.children[0]!.value);
  const hashAlgorithm = OID_TO_HASH[hashAlgOid] || 'SHA-256';
  const hashedMessage = messageImprint.children[1]!.value;
  const serialNumber = bytesToHex(tstInfo.children[3]!.value);
  const genTime = parseDerTime(tstInfo.children[4]!);

  let nonce: string | undefined;
  for (let i = 5; i < tstInfo.children.length; i++) {
    const child = tstInfo.children[i]!;
    // Nonce is an untagged INTEGER (tag 0x02)
    if (child.tagClass === 0 && child.tag === 0x02) {
      nonce = BigInt('0x' + bytesToHex(child.value)).toString(10);
      break;
    }
  }

  return {
    status,
    policyOid,
    hashAlgorithm,
    hashAlgorithmOid: hashAlgOid,
    hashedMessage,
    serialNumber,
    genTime,
    nonce,
    tokenContentInfoDer,
    cmsSignedData: cms,
  };
}
