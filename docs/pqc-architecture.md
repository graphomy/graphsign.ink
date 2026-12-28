# Graphsign.ink Post-Quantum Cryptography (PQC) Architecture

> Status: Implemented (V1 PQC + Legacy Compatibility)
> Primary Standard: NIST FIPS 204 (**ML-DSA-65**) & IETF **RFC 9882** (ML-DSA in CMS)
> Post-Quantum Timestamping: **BeatQuantum TSA** (RFC 3161 over ML-DSA-87 / SLH-DSA-SHA2-256f)

---

## 1. Architectural Overview

Graphsign.ink decouples document workflows, PDF assembly, and key custody from any single signature scheme via a modular cryptographic provider registry (`apps/api/src/crypto/`).

```
CertificateService / PadesSealingService / CscService / VerificationService
                                  │
                         KeyCustodyService
                                  │
                           CryptoRegistry
                   ┌──────────────┴──────────────┐
          WebCryptoProvider              NoblePqcProvider
    (RSA, ECDSA, + probed ML-DSA    (@noble/post-quantum pure TS:
     via webcrypto_modern_algorithms)  ML-DSA-44/65/87, SLH-DSA)
```

### Design Goals

- **Algorithm agility:** Signing records persist exact `algorithm`, `keyId`, `keyVersion`, `hashAlgorithm`, `publicKeyRef`, `signatureValue`, and `timestampToken` metadata.
- **Zero-rewrite extensibility:** Adding `ML-DSA-44`, `ML-DSA-87`, or `SLH-DSA` requires only parameter entries in `ALGORITHM_REGISTRY` (`apps/api/src/crypto/oids.ts`).
- **Backward compatibility:** Existing RSA (`RSA_2048`, `RSA_4096`) and ECDSA (`ECDSA_P256`, `ECDSA_P384`) seals remain verifiable and are never silently mutated or classified as invalid solely due to being classical.

---

## 2. Supported Algorithms & Identifiers

| Identifier          | Standard                 | OID                       | Digest  | Quantum Resistance | Role                             |
| :------------------ | :----------------------- | :------------------------ | :------ | :----------------- | :------------------------------- |
| `ML_DSA_65`         | NIST FIPS 204 / RFC 9882 | `2.16.840.1.101.3.4.3.18` | SHA-512 | Post-Quantum       | **Preferred default**            |
| `ML_DSA_44`         | NIST FIPS 204 / RFC 9882 | `2.16.840.1.101.3.4.3.17` | SHA-512 | Post-Quantum       | Compact PQC option               |
| `ML_DSA_87`         | NIST FIPS 204 / RFC 9882 | `2.16.840.1.101.3.4.3.19` | SHA-512 | Post-Quantum       | CNSA 2.0 / High Security         |
| `SLH_DSA_SHA2_128F` | NIST FIPS 205            | `2.16.840.1.101.3.4.3.21` | SHA-256 | Post-Quantum       | Future-ready hash-based          |
| `SLH_DSA_SHA2_256F` | NIST FIPS 205            | `2.16.840.1.101.3.4.3.25` | SHA-512 | Post-Quantum       | BeatQuantum EU TSA verification  |
| `SLH_DSA_SHA2_256S` | NIST FIPS 205            | `2.16.840.1.101.3.4.3.24` | SHA-512 | Post-Quantum       | BeatQuantum Root R3 verification |
| `RSA_2048`          | RFC 8017 / PKCS#1        | `1.2.840.113549.1.1.11`   | SHA-256 | Classical (Legacy) | Legacy & AATL compatibility      |
| `RSA_4096`          | RFC 8017 / PKCS#1        | `1.2.840.113549.1.1.11`   | SHA-256 | Classical (Legacy) | Legacy compatibility             |
| `ECDSA_P256`        | FIPS 186-5               | `1.2.840.10045.4.3.2`     | SHA-256 | Classical (Legacy) | Legacy compatibility             |
| `ECDSA_P384`        | FIPS 186-5               | `1.2.840.10045.4.3.3`     | SHA-384 | Classical (Legacy) | Legacy compatibility             |

---

## 3. Runtime & Cloudflare Workers Evaluation

- **Native Web Crypto:** Cloudflare Workers introduced `webcrypto_modern_algorithms` (October 2026) supporting `ML-DSA-44`, `ML-DSA-65`, and `ML-DSA-87` in `crypto.subtle`. `apps/api/wrangler.toml` enables this flag alongside `nodejs_compat`.
- **Dual Provider Fallback (`@noble/post-quantum`):** Because some Node/browser environments and native Web Crypto lack `SLH-DSA` (needed to verify BeatQuantum's `R3` root certificate), `WebCryptoProvider.probeNativeMlDsa()` probes `crypto.subtle` at runtime and seamlessly falls back to audited pure-TypeScript `@noble/post-quantum` (`0.8.1`) when native support is absent. PKCS#8 PQC decoding (`apps/api/src/crypto/asn1.ts`) supports both expanded secret keys and RFC 9881 `[0] seed` (32-byte seed) encodings across providers.

### Measured Performance (ML-DSA-65 in JS/V8)

- Key generation: ~40 ms
- Signing: ~8 ms
- Verification: ~3 ms
- End-to-end PDF sign: ~45 ms | PDF verify: ~20 ms
- Public key size: 1,952 bytes raw (`1,974` bytes SPKI DER)
- Signature size: 3,309 bytes

All operations run comfortably within Cloudflare Workers CPU and memory limits without external paid cryptographic APIs.

---

## 4. Key-Generation & Private-Key Management Model

### Key Generation & Versioning

1. When an organisation enables or uses `ML_DSA_65`, `CertificateService` generates an ML-DSA-65 key pair (`CryptoRegistry.generateKeyPair('ML_DSA_65')`) and builds an RFC 5280 / RFC 9881 X.509 v3 certificate signed with that key (`asn1.ts`).
2. Each key receives a unique `keyId`, SHA-256 `keyFingerprint`, `publicKeyPem` (SPKI), and `keyVersion` (`1` initially; `POST /api/v1/certificates/:id/rotate` increments `keyVersion` and retires previous versions in `signing_key_versions` without invalidating historical signatures).

### Private-Key Security & Envelope Encryption

- **Never plaintext in Neon PostgreSQL:** Private keys are encrypted with **AES-256-GCM** using a per-tenant, per-key Data Encryption Key derived via **HKDF-SHA256** from `KEY_CUSTODY_MASTER_KEY` (Cloudflare Worker Secret), with `organisationId|keyId|algorithm|v{keyVersion}` bound as Additional Authenticated Data (AAD).
- **Non-extractable Web Crypto Limitation:** While `crypto.subtle` supports `extractable: false` in memory, Web Crypto `CryptoKey` handles cannot be serialized to Neon PostgreSQL or shared across stateless Cloudflare Worker isolates. Therefore, reusable tenant keys are stored envelope-encrypted at rest and decrypted only inside the ephemeral Worker isolate during signing.
- **Production Guardrail:** `resolveMasterKey()` fails closed when `NODE_ENV === 'production'` and `KEY_CUSTODY_MASTER_KEY` (< 32 chars) is missing.
- **API Boundary:** `sanitizeCertificateRecord()` strips `encryptedPrivateKey` and private key material from all API responses.

### Production Limitations & Upgrade Path

- JavaScript V8 garbage collection cannot guarantee constant-time memory zeroization of decrypted private keys inside Workers isolates. For eIDAS QES or strict FIPS 140-3 Level 3 hardware custody, configure the isolated JVM/PKCS#11 signing boundary (`SIGNING_SERVICE_URL` / HSM).

---

## 5. Signing & Independent Verification Workflows

### Signing Flow (PAdES / RFC 9882 CMS)

1. Document is assembled as a PDF with `/ByteRange` and 128 KB (`262144` hex) `/Contents` placeholder (`ETSI.CAdES.detached` for PQC; `adbe.pkcs7.detached` for legacy RSA).
2. `PdfSignerEngine` computes the byte-range digest (`SHA-512` for ML-DSA per RFC 9882; `SHA-256`/`SHA-384` for RSA/ECDSA).
3. `SignedAttributes` (`contentType`, `signingTime`, `messageDigest`, `signingCertificateV2`) are DER-encoded as a canonical `SET` (`0x31`) and signed with the decrypted ML-DSA-65 private key.
4. `TsaService` computes `SHA-256(signatureValueBytes)` and requests an RFC 3161 timestamp over the **signature value** from BeatQuantum TSA (`https://tsa.beatquantum.com/cnsa`).
5. The CMS `SignedData` (embedding signer certificate + `TimeStampToken` in `unauthenticatedAttributes` OID `1.2.840.113549.1.9.16.2.14`) is written into `/Contents`.
6. `DocumentSeal` persists `algorithm`, `keyId`, `keyVersion`, `publicKeyRef`, `hashAlgorithm`, `signatureValue`, `timestampToken`, `timestampProvider`, `timestampAlgorithm`, and `validationEvidence`.

### Independent Verification Flow

Any recipient can verify a PDF via `POST /verify/file` or `POST /verify/offline` (without the original signing session or database):

1. Verify `/ByteRange` offsets and ensure zero-only padding after CMS DER inside `/Contents`.
2. Parse CMS `SignedData` (`parseCmsSignedData`) and identify `signatureAlgorithm` & `digestAlgorithm`.
3. Recompute the PDF byte-range hash and verify `messageDigest`.
4. Verify embedded self-signed certificate integrity (`tbsRaw`) and verify `signatureBytes` over `signedAttrsSetDer` using the embedded (or caller-supplied) public key.
5. Verify the embedded RFC 3161 `TimeStampToken` (`messageImprint === SHA-256(signatureBytes)`, TSA CMS signature, TSU validity at `genTime`, and certificate chain).
6. Report **Cryptographic Verification** separately from **Historical Timestamp Evidence** and classify quantum resistance (`POST_QUANTUM` vs `CLASSICAL_VULNERABLE`).

---

## 6. Post-Quantum Timestamping (BeatQuantum TSA)

Evaluation of **BeatQuantum TSA** (`https://beatquantum.com/tsa`, Disclosure v1.1):

- **Endpoints:**
  - `https://tsa.beatquantum.com/cnsa` — **ML-DSA-87** (FIPS 204, Policy OID `1.3.6.1.4.1.66626.1.1`, token ~13 KB)
  - `https://tsa.beatquantum.com/eu` — **SLH-DSA-SHA2-256f** (FIPS 205, Policy OID `1.3.6.1.4.1.66626.1.2`)
- **Root Trust:** Shared offline root `R3` (`SLH-DSA-SHA2-256s`, valid 20 years to 2046). Chain bundles: `https://beatquantum.com/pki/tsa/chain-cnsa.pem` and `chain-eu.pem`.
- **Compatibility & Verification:** Pure RFC 3161 DER over HTTPS (`SHA-256`, `SHA-384`, `SHA-512` accepted; SHA-1/MD5 rejected). Note that `openssl ts -verify` does not support ML-DSA/SLH-DSA; OpenSSL 4 `openssl cms -verify` or Graphsign's `TsaService.verifyTimestampToken()` must be used.
- **Revocation:** HTTP-only CRLs (`http://crl.beatquantum.com/*.crl`, port 80; no OCSP responder).
- **Terms & Limitations:** Free / no registration required; provided **"as is"** without SLA or liability; **not** an eIDAS Qualified Trust Service Provider (QTSP) and **not** in default browser/Adobe AATL root stores. Legacy workflows continue using FreeTSA (`https://freetsa.org/tsr`) / DigiCert / Sectigo.

---

### Adobe Acrobat & Third-Party PDF Viewer Compatibility

- **Why a viewer reports _"Document has been altered or corrupted"_:** PDF viewers report _"altered or corrupted"_ whenever either (a) `/ByteRange` digests mismatch or (b) CMS cryptographic signature verification returns `false` — which also occurs in older Adobe Acrobat builds that do not yet recognize post-quantum FIPS 204 ML-DSA OIDs (`2.16.840.1.101.3.4.3.18`) or BeatQuantum `ML-DSA-87` timestamps.
- **"Signer's identity is unknown":** Self-signed certificates are not in Adobe's commercial AATL store; trust the certificate per the verification FAQ for classical AATL-style workflows (`RSA_2048` / `ECDSA_P256`), and use `/verify` or `/verify/offline` for post-quantum `ML-DSA-65` + `BeatQuantum TSA` validation.
- **Key-Certificate Binding Guard:** `PdfSignerEngine.ensureValidCertificateAndKey()` verifies keypair correspondence before embedding any signer certificate into CMS `SignedData`.

---

## 7. Deployment & Independent Verification Guide

### Required Secrets & Environment Variables

1. Set Cloudflare Worker Secret:
   ```bash
   wrangler secret put KEY_CUSTODY_MASTER_KEY
   ```
   (Also configure `KEY_CUSTODY_MASTER_KEY` in GitHub Environment Secrets for CI/CD.)
2. Apply database migration to Neon PostgreSQL:
   ```bash
   pnpm --filter @graphsign/db exec prisma migrate deploy
   ```
3. Refresh TSA trust chain (Admin API `POST /api/v1/admin/trust-store/refresh`).

### Independently Verifying Signatures (Developers)

- **Via API / Offline Endpoint:**
  ```bash
  curl -X POST https://graphsign-api.kunal-f9f.workers.dev/verify/offline \
    -H "Content-Type: application/json" \
    -d '{"fileData": "<base64-signed-pdf>"}'
  ```
- **Via Programmatic TypeScript (`@noble/post-quantum`):**
  Parse `/ByteRange` and `/Contents <hex>` using `parseCmsSignedData()` (`apps/api/src/crypto/asn1.ts`), recompute `SHA-512` over the byte ranges, confirm `messageDigest`, and verify `signerInfo.signatureBytes` over `signerInfo.signedAttrsSetDer` with `ml_dsa65.verify(...)`.
- **Via OpenSSL 4 (for BeatQuantum TSA Token):**
  ```bash
  openssl cms -verify -in token.der -inform DER -CAfile chain-cnsa.pem -purpose timestampsign -out /dev/null
  ```
