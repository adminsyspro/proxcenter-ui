-- Desktops reached through RDP: what their preparation reads in Windows, and the automatic account.
ALTER TABLE "vdi_desktops" ADD COLUMN "prep_step" TEXT,
ADD COLUMN "prep_step_at" TIMESTAMP(3),
ADD COLUMN "rdp_cert_fingerprint" TEXT,
ADD COLUMN "machine_sid" TEXT,
ADD COLUMN "windows_account" TEXT,
ADD COLUMN "windows_password_enc" TEXT;

-- The account of a session is handed out once.
ALTER TABLE "vdi_sessions" ADD COLUMN "credentials_read_at" TIMESTAMP(3);

-- Networks the provider lets a tenant put its desktops in.
CREATE TABLE "vdi_tenant_networks" (
    "tenant_id" TEXT NOT NULL,
    "networks" TEXT[],
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_tenant_networks_pkey" PRIMARY KEY ("tenant_id")
);

-- Windows templates being prepared from a copy of a VM.
CREATE TABLE "vdi_template_builds" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "vdc_id" TEXT,
    "connection_id" TEXT NOT NULL,
    "source_vmid" INTEGER NOT NULL,
    "source_node" TEXT NOT NULL,
    "vmid" INTEGER,
    "node" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "step_at" TIMESTAMP(3) NOT NULL,
    "upid" TEXT,
    "error" TEXT,
    "error_detail" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_template_builds_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "vdi_template_builds_tenant_id_idx" ON "vdi_template_builds"("tenant_id");

ALTER TABLE "vdi_tenant_networks" ADD CONSTRAINT "vdi_tenant_networks_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_template_builds" ADD CONSTRAINT "vdi_template_builds_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
