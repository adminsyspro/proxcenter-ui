ALTER TABLE "custom_images" ADD COLUMN "insecure_tls" BOOLEAN NOT NULL DEFAULT false;

UPDATE "custom_images" SET "insecure_tls" = true WHERE "source_type" = 'url' AND "download_url" ILIKE 'https://%';
