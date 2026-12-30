-- Versions of a template, and the update of a pool from one to another.

-- What the administrator names and describes. Each version is a build.
CREATE TABLE "vdi_templates" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "vdc_id" TEXT,
    "connection_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_templates_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "vdi_templates_tenant_id_idx" ON "vdi_templates"("tenant_id");
ALTER TABLE "vdi_templates" ADD CONSTRAINT "vdi_templates_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Every build so far is the first version of a template of its own.
INSERT INTO "vdi_templates" ("id", "tenant_id", "vdc_id", "connection_id", "name", "note", "created_at")
SELECT "id", "tenant_id", "vdc_id", "connection_id", "name", "note", "created_at" FROM "vdi_template_builds";

ALTER TABLE "vdi_template_builds"
    ADD COLUMN "template_id" TEXT,
    ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN "system_name" TEXT,
    ADD COLUMN "cores" INTEGER,
    ADD COLUMN "memory_mb" INTEGER,
    ADD COLUMN "finished_at" TIMESTAMP(3);
-- The note was that of the template: a version has its own from now on.
UPDATE "vdi_template_builds" SET "template_id" = "id", "note" = NULL, "finished_at" = CASE WHEN "step" = 'done' THEN "step_at" END;
ALTER TABLE "vdi_template_builds" ALTER COLUMN "template_id" SET NOT NULL, ALTER COLUMN "version" DROP DEFAULT;
CREATE UNIQUE INDEX "vdi_template_builds_template_id_version_key" ON "vdi_template_builds"("template_id", "version");
-- NO ACTION, not RESTRICT: a tenant that is deleted takes both away in one statement.
ALTER TABLE "vdi_template_builds" ADD CONSTRAINT "vdi_template_builds_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "vdi_templates"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- The template a desktop was cloned from. That of its pool never changed until now.
ALTER TABLE "vdi_desktops"
    ADD COLUMN "template_vmid" INTEGER,
    ADD COLUMN "update_id" TEXT,
    ADD COLUMN "sign_out_at" TIMESTAMP(3);
UPDATE "vdi_desktops" d SET "template_vmid" = p."template_vmid" FROM "vdi_pools" p WHERE p."id" = d."pool_id";

CREATE TABLE "vdi_pool_updates" (
    "id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "build_id" TEXT,
    "version" INTEGER NOT NULL,
    "from_vmid" INTEGER NOT NULL,
    "from_version" INTEGER,
    "start_at" TIMESTAMP(3) NOT NULL,
    "sessions" TEXT NOT NULL DEFAULT 'wait',
    "keep_open" INTEGER NOT NULL DEFAULT 0,
    "locale" TEXT NOT NULL DEFAULT 'en',
    "state" TEXT NOT NULL DEFAULT 'scheduled',
    "total" INTEGER,
    "error" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "vdi_pool_updates_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "vdi_pool_updates_sessions_check" CHECK ("sessions" IN ('wait', 'close')),
    CONSTRAINT "vdi_pool_updates_state_check" CHECK ("state" IN ('scheduled', 'running', 'done', 'stopped', 'cancelled'))
);
CREATE INDEX "vdi_pool_updates_pool_id_created_at_idx" ON "vdi_pool_updates"("pool_id", "created_at");
-- One at a time for a pool.
CREATE UNIQUE INDEX "vdi_pool_updates_active_key" ON "vdi_pool_updates"("pool_id") WHERE "state" IN ('scheduled', 'running');
ALTER TABLE "vdi_pool_updates" ADD CONSTRAINT "vdi_pool_updates_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "vdi_pools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "vdi_pool_updates" ADD CONSTRAINT "vdi_pool_updates_build_id_fkey" FOREIGN KEY ("build_id") REFERENCES "vdi_template_builds"("id") ON DELETE SET NULL ON UPDATE CASCADE;
