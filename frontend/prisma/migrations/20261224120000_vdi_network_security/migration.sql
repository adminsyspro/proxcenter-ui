-- Networks the desktops of a pool live in (CIDR): the portal is only sent to an address inside them.
ALTER TABLE "vdi_pools" ADD COLUMN "desktop_networks" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Where the pinned host key comes from, and the step of the boot that reads it.
ALTER TABLE "vdi_desktops" ADD COLUMN "ssh_host_key_source" TEXT,
ADD COLUMN "host_key_step" TEXT,
ADD COLUMN "host_key_step_at" TIMESTAMP(3);

-- Every key pinned so far was trusted on first use.
UPDATE "vdi_desktops" SET "ssh_host_key_source" = 'first_use' WHERE "ssh_host_key" IS NOT NULL;

-- Realms a portal may speak for.
CREATE TABLE "vdi_portal_realms" (
    "portal_id" TEXT NOT NULL,
    "realm_id" TEXT NOT NULL,

    CONSTRAINT "vdi_portal_realms_pkey" PRIMARY KEY ("portal_id", "realm_id")
);

CREATE INDEX "vdi_portal_realms_realm_id_idx" ON "vdi_portal_realms"("realm_id");

ALTER TABLE "vdi_portal_realms" ADD CONSTRAINT "vdi_portal_realms_portal_id_fkey" FOREIGN KEY ("portal_id") REFERENCES "vdi_portals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_portal_realms" ADD CONSTRAINT "vdi_portal_realms_realm_id_fkey" FOREIGN KEY ("realm_id") REFERENCES "vdi_realms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Existing portals keep serving every existing realm until an admin restricts them.
INSERT INTO "vdi_portal_realms" ("portal_id", "realm_id")
SELECT p."id", r."id" FROM "vdi_portals" p CROSS JOIN "vdi_realms" r;
