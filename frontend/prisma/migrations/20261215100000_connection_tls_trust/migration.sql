ALTER TABLE "Connection" ADD COLUMN "tls_trust_kind" TEXT;
ALTER TABLE "Connection" ADD COLUMN "tls_trust_pem" TEXT;
ALTER TABLE "Connection" ADD COLUMN "tls_trust_fingerprint" TEXT;
ALTER TABLE "Connection" ADD COLUMN "tls_check_name" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Connection" ADD COLUMN "tls_confirmed_by" TEXT;
ALTER TABLE "Connection" ADD COLUMN "tls_confirmed_at" TIMESTAMP(3);
