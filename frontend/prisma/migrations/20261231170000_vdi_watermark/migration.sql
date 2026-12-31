-- What the portal writes over the sessions of a pool (roadmap#285): user, address, date, machine. Empty: nothing.
ALTER TABLE "vdi_pools" ADD COLUMN "watermark" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
