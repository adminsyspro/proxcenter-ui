-- Envelope encryption (roadmap#311): wrapped data keys, the processes that
-- hold them, and the values left under each key.

-- CreateTable
CREATE TABLE "encryption_keys" (
    "kid" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "wrapped" TEXT NOT NULL,
    "kek_ref" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activated_at" TIMESTAMP(3),
    "retired_at" TIMESTAMP(3),
    "created_by" TEXT,

    CONSTRAINT "encryption_keys_pkey" PRIMARY KEY ("kid")
);

-- CreateIndex
CREATE INDEX "encryption_keys_state_idx" ON "encryption_keys"("state");

-- One key seals new values per purpose. Not expressible in the Prisma schema.
CREATE UNIQUE INDEX "encryption_keys_one_active_per_purpose" ON "encryption_keys"("purpose") WHERE "state" = 'active';

-- CreateTable
CREATE TABLE "encryption_key_holders" (
    "process_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "node" TEXT NOT NULL,
    "kids" TEXT[],
    "writes_v2" BOOLEAN NOT NULL DEFAULT false,
    "seen_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "encryption_key_holders_pkey" PRIMARY KEY ("process_id")
);

-- CreateTable
CREATE TABLE "encryption_key_usage" (
    "side" TEXT NOT NULL,
    "kid" TEXT NOT NULL,
    "remaining" INTEGER NOT NULL,
    "checked_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "encryption_key_usage_pkey" PRIMARY KEY ("side","kid")
);
