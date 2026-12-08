-- Migration: 20261208_pqc_ml_dsa
-- Additive, backward-compatible schema migration for modular PQC (ML-DSA-65 / FIPS 204)
-- signing, versioned encrypted key custody, and post-quantum RFC 3161 timestamping (INK-249).

-- 1. Organisation preferred algorithm & TSA policy
ALTER TABLE "organisations"
    ADD COLUMN IF NOT EXISTS "preferred_signing_algorithm" VARCHAR(50) NOT NULL DEFAULT 'ML_DSA_65',
    ADD COLUMN IF NOT EXISTS "preferred_tsa_provider" VARCHAR(50) NOT NULL DEFAULT 'BEATQUANTUM_CNSA';

-- 2. Agreement optional signing algorithm (NULL preserves legacy defaults for existing agreements)
ALTER TABLE "agreements"
    ADD COLUMN IF NOT EXISTS "signing_algorithm" VARCHAR(50);

-- 3. SigningCertificate: widen algorithm, add key version, SPKI public key, and envelope-encrypted private key custody
ALTER TABLE "signing_certificates"
    ALTER COLUMN "algorithm" TYPE VARCHAR(50);

ALTER TABLE "signing_certificates"
    ADD COLUMN IF NOT EXISTS "key_version" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS "public_key_pem" TEXT,
    ADD COLUMN IF NOT EXISTS "encrypted_private_key" TEXT,
    ADD COLUMN IF NOT EXISTS "key_storage_mode" VARCHAR(30) NOT NULL DEFAULT 'ENVELOPE_AES_GCM';

CREATE INDEX IF NOT EXISTS "idx_signing_certificates_org_algorithm"
    ON "signing_certificates"("organisation_id", "algorithm");

-- 4. SigningKeyVersion: versioned key custody records for non-destructive rotation
CREATE TABLE IF NOT EXISTS "signing_key_versions" (
    "id" UUID PRIMARY KEY,
    "organisation_id" UUID NOT NULL REFERENCES "organisations"("id") ON DELETE CASCADE,
    "certificate_id" UUID REFERENCES "signing_certificates"("id") ON DELETE SET NULL,
    "key_id" VARCHAR(255) NOT NULL UNIQUE,
    "algorithm" VARCHAR(50) NOT NULL,
    "key_version" INTEGER NOT NULL DEFAULT 1,
    "public_key_pem" TEXT NOT NULL,
    "key_fingerprint" VARCHAR(128) NOT NULL,
    "encrypted_private_key" TEXT,
    "key_storage_mode" VARCHAR(30) NOT NULL DEFAULT 'ENVELOPE_AES_GCM',
    "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ,
    CONSTRAINT "signing_key_versions_cert_version_uniq" UNIQUE ("certificate_id", "key_version")
);

CREATE INDEX IF NOT EXISTS "idx_signing_key_versions_org"
    ON "signing_key_versions"("organisation_id");
CREATE INDEX IF NOT EXISTS "idx_signing_key_versions_org_algo_status"
    ON "signing_key_versions"("organisation_id", "algorithm", "status");
CREATE INDEX IF NOT EXISTS "idx_signing_key_versions_fingerprint"
    ON "signing_key_versions"("key_fingerprint");

-- 5. DocumentSeal: widen algorithm, store full PQC & TSA verification evidence
ALTER TABLE "document_seals"
    ALTER COLUMN "algorithm" TYPE VARCHAR(50);

ALTER TABLE "document_seals"
    ADD COLUMN IF NOT EXISTS "key_id" VARCHAR(255),
    ADD COLUMN IF NOT EXISTS "key_version" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS "public_key_ref" TEXT,
    ADD COLUMN IF NOT EXISTS "hash_algorithm" VARCHAR(30) NOT NULL DEFAULT 'SHA-256',
    ADD COLUMN IF NOT EXISTS "signature_value" TEXT,
    ADD COLUMN IF NOT EXISTS "timestamp_token" TEXT,
    ADD COLUMN IF NOT EXISTS "timestamp_provider" VARCHAR(100),
    ADD COLUMN IF NOT EXISTS "timestamp_algorithm" VARCHAR(50),
    ADD COLUMN IF NOT EXISTS "verification_status" VARCHAR(30) NOT NULL DEFAULT 'VALID',
    ADD COLUMN IF NOT EXISTS "validation_evidence" JSONB,
    ADD COLUMN IF NOT EXISTS "signer_id" UUID;

CREATE INDEX IF NOT EXISTS "idx_document_seals_algorithm"
    ON "document_seals"("algorithm");
CREATE INDEX IF NOT EXISTS "idx_document_seals_key_id"
    ON "document_seals"("key_id");

-- 6. Row-Level Security (RLS) for signing_key_versions
ALTER TABLE "signing_key_versions" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_signing_key_versions') THEN
        CREATE POLICY tenant_isolation_signing_key_versions ON "signing_key_versions"
            FOR ALL
            USING (organisation_id IN (SELECT id FROM organisations WHERE tenant_id = current_setting('app.current_tenant', true)::uuid))
            WITH CHECK (organisation_id IN (SELECT id FROM organisations WHERE tenant_id = current_setting('app.current_tenant', true)::uuid));
    END IF;
END $$;

