# Technology Stack

> Source of truth: [Confluence — Technology Stack](https://graphomy.atlassian.net/wiki/spaces/INK/pages/1245185)

**Principle:** Free-tier-first, standards-based, self-hostable.

## Stack Summary

| Layer                | Selected                                                               | Phase |
| -------------------- | ---------------------------------------------------------------------- | ----- |
| Language             | TypeScript 5.9.3 (strict)                                              | MVP-0 |
| Frontend             | Next.js 16.5.3 (React 19), Tailwind CSS 4.3.5, PDF.js 5.7.284          | MVP-0 |
| API                  | Hono 5.0.6 on Cloudflare Workers (`webcrypto_modern_algorithms`)       | MVP-0 |
| Cryptography (PQC)   | Web Crypto + `@noble/post-quantum 0.8.1` (FIPS 204 ML-DSA-65, SLH-DSA) | V1    |
| Database             | Neon Postgres 15+ + Prisma 7.10.1 (`@prisma/adapter-neon`)             | MVP-0 |
| ORM                  | Prisma 7.10.1                                                          | MVP-0 |
| Object Storage       | Cloudflare R2 (10 GB free, no egress)                                  | MVP-0 |
| PDF Signing          | In-process CMS `SignedData` (ML-DSA-65 / RSA / ECDSA) + optional DSS   | V1    |
| Remote Signing       | CSC (Cloud Signature Consortium) standard                              | V2→V3 |
| Timestamping         | BeatQuantum TSA (`ML-DSA-87`) PQC + FreeTSA / DigiCert (RFC 3161)      | V1    |
| Key Custody          | HKDF-SHA256 + AES-256-GCM envelope encryption (optional HSM/PKCS#11)   | V1    |
| Auth / IdP           | Web Crypto JWT (`HS256`) + TOTP MFA + scrypt                           | V1    |
| MFA                  | Standard TOTP libraries                                                | V1    |
| Email                | Resend (~3,000/mo free)                                                | MVP-0 |
| SMS                  | Twilio (pay per message)                                               | V2    |
| Queue / Jobs         | Cloudflare Queues + Cron (pg-boss for self-host)                       | V1    |
| AI Drafting          | BYOM adapter + Ollama (local)                                          | V1    |
| Frontend Hosting     | Cloudflare Pages                                                       | MVP-0 |
| Compute Hosting      | Cloudflare Workers (100k req/day free)                                 | MVP-0 |
| Signing Service Host | Fly.io / Railway (JVM container)                                       | V1    |
| Edge / WAF / CDN     | Cloudflare                                                             | MVP-0 |
| Error Monitoring     | Sentry                                                                 | V1    |
| Analytics            | PostHog (self-host option)                                             | V1    |
| CI/CD                | GitHub Actions                                                         | MVP-0 |
| Containerisation     | Docker + Docker Compose                                                | V1    |
| Testing              | Vitest/Jest (unit), Playwright (E2E)                                   | MVP-0 |
| Package Manager      | pnpm                                                                   | MVP-0 |

## Selection Criteria

1. **Free to start** — generous free tier or permissive open-source license
2. **No security compromise** — encryption, isolation, key custody non-negotiable
3. **Scales smoothly** — paid path is a config change, not a re-architecture
4. **Self-hostable** — same core runs on customer infrastructure
5. **Standards-based** — PAdES, RFC 3161, CSC, OIDC/SAML/SCIM, S3 API
6. **CSC standard** — signing service implements Cloud Signature Consortium API

## Signing Service Runtime

The signing service is a **dedicated JVM microservice** (EU DSS + Apache PDFBox). It runs as a container on Fly.io/Railway, NOT on Cloudflare Workers.

| Aspect            | JVM + EU DSS/PDFBox             |
| ----------------- | ------------------------------- |
| PAdES B-T → B-LTA | Mature, built-in                |
| CSC client        | Provided by EU DSS              |
| eIDAS trust lists | Supported                       |
| Deployment        | Container, private network only |

## Self-Host Alternatives

| Hosted            | Self-Host Alternative      |
| ----------------- | -------------------------- |
| Cloudflare R2     | MinIO (S3-compatible)      |
| Neon Postgres     | PostgreSQL 15+ Docker      |
| Cloudflare Queues | pg-boss (jobs on Postgres) |
| Resend            | Operator SMTP              |
| Sentry            | GlitchTip                  |
| PostHog           | Umami                      |

## Cost Progression

| Stage            | Monthly Infra     |
| ---------------- | ----------------- |
| Build / MVP-0    | ~$0 (domain only) |
| Private beta     | ~$0–25            |
| Early revenue    | ~$50–300          |
| Enterprise scale | $300 → several $k |
