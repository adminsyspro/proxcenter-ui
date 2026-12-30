-- The key-encrypting key set from the settings card (roadmap#311): a KMS and
-- its credential, sealed under a key derived from APP_SECRET.

-- CreateTable
CREATE TABLE "encryption_kek_settings" (
    "id" TEXT NOT NULL DEFAULT 'kek',
    "sealed" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT,

    CONSTRAINT "encryption_kek_settings_pkey" PRIMARY KEY ("id")
);
