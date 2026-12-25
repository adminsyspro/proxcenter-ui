-- The VDI no longer offers SSH: a desktop is reached through its graphical consoles.

-- Open SSH sessions end here. Their desktop goes back to its user, unless another session of it is still open: nothing else would do it later.
WITH ended AS (
    UPDATE "vdi_sessions" SET "ended_at" = now() AT TIME ZONE 'UTC', "close_reason" = 'closed'
    WHERE "protocol" = 'ssh' AND "ended_at" IS NULL
    RETURNING "desktop_id"
)
UPDATE "vdi_desktops" d SET "state" = 'assigned', "last_session_end_at" = now() AT TIME ZONE 'UTC'
WHERE d."state" = 'in_use'
  AND d."id" IN (SELECT "desktop_id" FROM ended)
  AND NOT EXISTS (SELECT 1 FROM "vdi_sessions" s WHERE s."desktop_id" = d."id" AND s."ended_at" IS NULL AND s."protocol" <> 'ssh');

-- A pool that only offered SSH falls back to noVNC, which every VM has.
UPDATE "vdi_pools" SET "protocols" = array_remove("protocols", 'ssh') WHERE 'ssh' = ANY("protocols");
UPDATE "vdi_pools" SET "protocols" = ARRAY['novnc'] WHERE cardinality("protocols") = 0;
UPDATE "vdi_pools" SET "last_error" = NULL WHERE "last_error" LIKE 'host\_key\_%';

-- JSON null: the portal picks the protocol by itself.
UPDATE "vdi_users" SET "preferences" = jsonb_set("preferences", '{defaultProtocol}', 'null'::jsonb) WHERE "preferences"->>'defaultProtocol' = 'ssh';

-- Desktops caught while their host key was read, or refused for it. Nobody had them, but their VM may have been removed since.
-- Marked vm_missing, the next reconciler pass frees each one whose VM is there, and leaves the others in error for the admin.
UPDATE "vdi_desktops" SET "state" = 'error', "error" = 'vm_missing', "attempts" = 0
WHERE ("state" = 'provisioning' AND "host_key_step" IS NOT NULL)
   OR ("state" = 'error' AND ("host_key_step" IS NOT NULL OR "error" LIKE 'host\_key\_%'));

ALTER TABLE "vdi_pools" DROP COLUMN "ssh_port";

ALTER TABLE "vdi_desktops" DROP COLUMN "ssh_host_key",
DROP COLUMN "ssh_host_key_source",
DROP COLUMN "host_key_step",
DROP COLUMN "host_key_step_at";
