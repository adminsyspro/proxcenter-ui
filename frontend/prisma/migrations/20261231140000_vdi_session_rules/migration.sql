-- What becomes of a session and of a desktop once its user has left, per pool.
ALTER TABLE "vdi_pools"
    ADD COLUMN "idle_minutes" INTEGER,
    ADD COLUMN "sign_out_minutes" INTEGER,
    ADD COLUMN "apps_sign_out_minutes" INTEGER,
    ADD COLUMN "power_policy" TEXT NOT NULL DEFAULT 'none',
    ADD COLUMN "allow_restart" BOOLEAN NOT NULL DEFAULT true,
    ADD CONSTRAINT "vdi_pools_power_policy_check" CHECK ("power_policy" IN ('none', 'always_on', 'off_after_sign_out'));

ALTER TABLE "vdi_desktops"
    ADD COLUMN "asked_at" TIMESTAMP(3),
    ADD COLUMN "closing_at" TIMESTAMP(3),
    ADD COLUMN "signed_out_at" TIMESTAMP(3),
    ADD COLUMN "shut_down_at" TIMESTAMP(3),
    ADD COLUMN "rule_error" TEXT,
    ADD COLUMN "session_rules" TEXT;

-- What every server of applications was given so far, the same for all: signed out two
-- hours after the session was cut, a minute after its last application.
UPDATE "vdi_pools" SET "sign_out_minutes" = 120, "apps_sign_out_minutes" = 1 WHERE "type" = 'apps';
UPDATE "vdi_desktops" d SET "session_rules" = '120/1' FROM "vdi_pools" p WHERE p."id" = d."pool_id" AND p."type" = 'apps' AND d."rdp_cert_fingerprint" IS NOT NULL;
