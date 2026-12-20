-- The key-encrypting keys each process can use (roadmap#311): the keys are
-- rewrapped under a new one only once every live process can use it.

-- AlterTable
ALTER TABLE "encryption_key_holders" ADD COLUMN "kek_refs" TEXT[] DEFAULT ARRAY[]::TEXT[];
