-- A desktop is opened over RDP only. noVNC and SPICE stay the consoles of the administrators.

-- Open noVNC and SPICE sessions end here. Their desktop goes back to its user, unless an RDP session of it is still open: nothing else would do it later.
WITH ended AS (
    UPDATE "vdi_sessions" SET "ended_at" = now() AT TIME ZONE 'UTC', "close_reason" = 'closed'
    WHERE "protocol" IN ('novnc', 'spice') AND "ended_at" IS NULL
    RETURNING "desktop_id"
)
UPDATE "vdi_desktops" d SET "state" = 'assigned', "last_session_end_at" = now() AT TIME ZONE 'UTC'
WHERE d."state" = 'in_use'
  AND d."id" IN (SELECT "desktop_id" FROM ended)
  AND NOT EXISTS (SELECT 1 FROM "vdi_sessions" s WHERE s."desktop_id" = d."id" AND s."ended_at" IS NULL AND s."protocol" NOT IN ('novnc', 'spice'));

-- A pool that did not offer RDP offers nothing any more: its desktops were not prepared for it. It is shown, and not opened.
UPDATE "vdi_pools" SET "protocols" = CASE WHEN 'rdp' = ANY("protocols") THEN ARRAY['rdp']::TEXT[] ELSE ARRAY[]::TEXT[] END;
ALTER TABLE "vdi_pools" ALTER COLUMN "protocols" SET DEFAULT ARRAY['rdp']::TEXT[];

-- With one protocol there is no default one to choose.
UPDATE "vdi_users" SET "preferences" = "preferences" - 'defaultProtocol' WHERE "preferences" ? 'defaultProtocol';
