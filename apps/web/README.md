# Graphsign.ink Web Portal (`@graphsign/web`)

Frontend portal built with **Next.js 16.5.3**, **React 19**, **Tailwind CSS 4.3.5**, **PDF.js 5.7.284**, and **Geist / Roboto** typography, deployed on Cloudflare Pages.

## Local Development

```bash
# From workspace root
pnpm dev:web
```

Ensure `apps/web/.env.local` sets:

```env
NEXT_PUBLIC_API_URL="http://localhost:8787"
```

Open [http://localhost:3000](http://localhost:3000).

## Key Routes

- `/` — Product landing page featuring Post-Quantum & Hybrid Digital Signatures
- `/agreements`, `/agreements/edit` — Agreement lifecycle management and drag-and-drop field editor
- `/sign/[token]` — Public & authenticated signing portal (Roboto 11px standardized fields + ESIGN/eIDAS consent)
- `/verify`, `/verify/[token]` — Public seal, hash, and offline PDF verification (ML-DSA-65, RSA, ECDSA, and BeatQuantum TSA)
- `/settings/certificates`, `/settings/organisation` — Key generation/rotation, signing algorithm policy, and TSA selection

## Verification

```bash
pnpm --filter @graphsign/web typecheck
pnpm --filter @graphsign/web lint
pnpm --filter @graphsign/web test
pnpm --filter @graphsign/web exec next build --webpack
```
