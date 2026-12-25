-- Active Directory domains the desktops of a pool can join. Additive: every
-- existing pool keeps the automatic account.
CREATE TABLE "vdi_domains" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "dns_name" TEXT NOT NULL,
    "netbios_name" TEXT NOT NULL,
    "controllers" TEXT[],
    "ca_pem" TEXT,
    "bind_user" TEXT NOT NULL,
    "bind_password_enc" TEXT NOT NULL,
    "computers_ou" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_domains_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vdi_domains_name_key" ON "vdi_domains"("name");

-- Tenants the provider lends a domain to.
CREATE TABLE "vdi_domain_tenants" (
    "domain_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,

    CONSTRAINT "vdi_domain_tenants_pkey" PRIMARY KEY ("domain_id","tenant_id")
);

CREATE INDEX "vdi_domain_tenants_tenant_id_idx" ON "vdi_domain_tenants"("tenant_id");

ALTER TABLE "vdi_pools" ADD COLUMN "domain_id" TEXT;

CREATE INDEX "vdi_pools_domain_id_idx" ON "vdi_pools"("domain_id");

ALTER TABLE "vdi_desktops" ADD COLUMN "ad_object_guid" TEXT,
ADD COLUMN "ad_controller" TEXT,
ADD COLUMN "ad_joined_at" TIMESTAMP(3),
ADD COLUMN "windows_account_sid" TEXT;

ALTER TABLE "vdi_domain_tenants" ADD CONSTRAINT "vdi_domain_tenants_domain_id_fkey" FOREIGN KEY ("domain_id") REFERENCES "vdi_domains"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_domain_tenants" ADD CONSTRAINT "vdi_domain_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_pools" ADD CONSTRAINT "vdi_pools_domain_id_fkey" FOREIGN KEY ("domain_id") REFERENCES "vdi_domains"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
