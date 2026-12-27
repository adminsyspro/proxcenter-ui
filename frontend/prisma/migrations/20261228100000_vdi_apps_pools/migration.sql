-- Pools of application servers (type `apps`). Additive: every existing pool and desktop stays as before.
ALTER TABLE "vdi_pools" ADD COLUMN "sessions_per_server" INTEGER,
ADD COLUMN "license_server" TEXT;

ALTER TABLE "vdi_desktops" ADD COLUMN "maintenance_at" TIMESTAMP(3),
ADD COLUMN "license_server" TEXT,
ADD COLUMN "server_seen_at" TIMESTAMP(3),
ADD COLUMN "server_info" JSONB;
