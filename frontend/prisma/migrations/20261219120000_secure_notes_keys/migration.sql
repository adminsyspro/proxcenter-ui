-- CreateTable
CREATE TABLE "secure_notes_keys" (
    "tenant_id" TEXT NOT NULL,
    "salt" TEXT NOT NULL,
    "iterations" INTEGER NOT NULL,
    "proof_hash" TEXT NOT NULL,
    "previous_keys" JSONB NOT NULL DEFAULT '[]',
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "secure_notes_keys_pkey" PRIMARY KEY ("tenant_id")
);

-- AddForeignKey
ALTER TABLE "secure_notes_keys" ADD CONSTRAINT "secure_notes_keys_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
