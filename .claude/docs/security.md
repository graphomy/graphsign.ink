# Security Standards

> Source of truth: [Confluence — Security Architecture and API Standards](https://graphomy.atlassian.net/wiki/spaces/INK/pages/852307)

Security is mandatory. Never trade security for convenience.

## Encryption

### In Transit

- TLS 1.3 enforced for all communications

### At Rest

- **Database:** Neon PostgreSQL storage-level encryption (AES-256 at rest) + TLS in transit
- **Object storage:** Cloudflare R2 / MinIO server-side encryption
- **Private signing keys:** Never stored in plaintext; envelope-encrypted in PostgreSQL using **AES-256-GCM** with per-tenant, per-key Data Encryption Keys derived via **HKDF-SHA256** from `KEY_CUSTODY_MASTER_KEY` and bound with tenant/key AAD (`organisationId|keyId|algorithm|v{keyVersion}`)

### Key Management

- **Envelope Key Custody (`KeyCustodyService`):** AES-256-GCM wrapped private keys in `signing_certificates` and `signing_key_versions`; fails closed in production if `KEY_CUSTODY_MASTER_KEY` is missing (< 32 chars)
- **Optional External HSM / JVM Custody:** Supported via `SIGNING_SERVICE_URL` / PKCS#11 for FIPS 140-3 Level 3 / eIDAS QES
- **Versioned Key Rotation:** `POST /api/v1/certificates/:id/rotate` increments `keyVersion` while retaining retired public keys so historical signatures stay verifiable
- **Least-privilege API Boundary:** `sanitizeCertificateRecord()` strips `encryptedPrivateKey` from all frontend/API responses

### Digital Signatures & Algorithms

- **Primary Post-Quantum Default:** **ML-DSA-65** (NIST FIPS 204 / RFC 9882 CMS `SignedData`, `SHA-512` digest)
- **Extensible Registry:** `ML-DSA-44`, `ML-DSA-87`, `SLH-DSA` (`FIPS 205`), plus legacy **RSA-2048/4096** and **ECDSA P-256/P-384** backward compatibility
- **Timestamping:** **BeatQuantum TSA** (`ML-DSA-87` / `SLH-DSA-SHA2-256f` over the signature value bytes) + legacy FreeTSA / DigiCert / Sectigo

## Authentication

- Stateless Web Crypto JWT (`HMAC-SHA256` / `HS256`) + HTTP-only refresh token rotation (`refresh_sessions`)
- Passwords hashed with `scrypt` + per-user salt
- MFA (TOTP) — enforceable at org level, mandatory for admins/super-admin
- Recovery codes generated and securely stored
- Short sessions (15m access tokens)

## Authorization

- RBAC with least privilege
- Default deny
- Roles: Author, Reviewer/Approver, Signer, Org Admin, Super Admin

## Tenant Isolation

- **Database:** Row-Level Security on every tenant table
- **API:** Every call validates tenant context
- **Storage:** Object storage partitioned by tenant
- **Signing:** Least-privilege; only component with signing key access

## Secrets

Never store in code: API keys, passwords, certificates, JWT secrets, signing keys.

## OWASP Top 10 Protection

- Input validation and sanitization
- Output encoding
- CSRF protection
- XSS prevention (CSP, secure headers)
- SQL injection prevention (Prisma ORM)
- Secure authentication and session management
- HSTS, X-Frame-Options, Content-Security-Policy

## Input Validation

Validate every request, every field, every upload. Use Zod for schema validation. Allowlists over denylists.

## File Upload

- Virus scan
- Validate MIME type
- Validate extension
- Limit size

## Rate Limiting

| Endpoint       | Limit                   |
| -------------- | ----------------------- |
| Authentication | 10 req/min per IP       |
| Signing        | 5 req/min per user      |
| General API    | 100 req/min per API key |
| Webhooks       | Async, queue-based      |

Rate limit headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`.

## Logging

Never log: passwords, API keys, certificates, JWT tokens, customer documents.

## Audit Logging

- Append-only — cannot be modified
- Hash-chained — cryptographic tamper-evidence
- Exportable — full audit log export
- Configurable retention periods
- All actions logged (document creation, signing, admin actions)

## Document Integrity

- PAdES B-T / B-LTA sealing (`ML-DSA-65` PQC default & legacy `RSA-2048` / `ECDSA`)
- Verification independence — documents verify offline or via `/verify/offline` without database state
- RFC 3161 trusted timestamps embedded in CMS unsigned attributes (`TimeStampToken` over signature value bytes)

## Data Classification

| Data Type               | Classification | Protection                                          |
| ----------------------- | -------------- | --------------------------------------------------- |
| Document content        | Confidential   | TLS 1.3 in transit, DB/R2 encryption at rest, PAdES |
| Signatures & audit logs | Confidential   | SHA-256 hash-chained, append-only, RLS isolated     |
| User PII                | Confidential   | Neon AES-256 at rest, RLS tenant access-controlled  |
| API keys & credentials  | Secret         | SHA-256 hashed / Worker secrets, never logged       |
| Signing private keys    | Secret         | HKDF-SHA256 + AES-256-GCM wrapped (or external HSM) |

## Compliance Framework

| Framework      | Level     | Edition               |
| -------------- | --------- | --------------------- |
| eIDAS SES      | Simple    | All (Free)            |
| eIDAS AES      | Advanced  | All (BYO Certificate) |
| eIDAS QES      | Qualified | Enterprise (V3)       |
| ESIGN Act      | Federal   | All                   |
| UETA           | State     | All                   |
| 21 CFR Part 11 | Full      | Enterprise (V3)       |

## AI Rules

Whenever generating code, perform security review first. Reference this document.
