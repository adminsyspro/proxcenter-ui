CREATE TABLE "vdi_realms" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL DEFAULT 'default',
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_realms_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_users" (
    "id" TEXT NOT NULL,
    "realm_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "display_name" TEXT,
    "groups" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "preferences" JSONB,
    "last_login_at" TIMESTAMP(3),
    "disabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_users_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_portals" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "public_key" TEXT NOT NULL,
    "allowed_cidrs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "last_seen_at" TIMESTAMP(3),
    "last_version" TEXT,
    "login_message" TEXT,
    "support_text" TEXT,
    "support_url" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_portals_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_broker_identity" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "cert_pem" TEXT NOT NULL,
    "key_enc" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_broker_identity_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vdi_realms_tenant_id_name_key" ON "vdi_realms"("tenant_id", "name");

CREATE INDEX "vdi_users_tenant_id_idx" ON "vdi_users"("tenant_id");

CREATE UNIQUE INDEX "vdi_users_realm_id_subject_key" ON "vdi_users"("realm_id", "subject");

CREATE UNIQUE INDEX "vdi_portals_name_key" ON "vdi_portals"("name");

ALTER TABLE "vdi_users" ADD CONSTRAINT "vdi_users_realm_id_fkey" FOREIGN KEY ("realm_id") REFERENCES "vdi_realms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "vdi_pools" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL DEFAULT 'default',
    "vdc_id" TEXT,
    "connection_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'persistent',
    "protocols" TEXT[] DEFAULT ARRAY['novnc', 'spice']::TEXT[],
    "template_vmid" INTEGER NOT NULL,
    "template_node" TEXT NOT NULL,
    "name_pattern" TEXT NOT NULL,
    "min_size" INTEGER NOT NULL,
    "max_size" INTEGER NOT NULL,
    "spare_count" INTEGER NOT NULL,
    "target_node" TEXT,
    "target_storage" TEXT,
    "max_concurrent_per_node" INTEGER NOT NULL DEFAULT 2,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "last_error" TEXT,
    "deleting_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_pools_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_desktops" (
    "id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "vmid" INTEGER NOT NULL,
    "node" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'provisioning',
    "assigned_vdi_user_id" TEXT,
    "last_session_end_at" TIMESTAMP(3),
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_desktops_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_entitlements" (
    "id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "vdi_user_id" TEXT,
    "realm_id" TEXT,
    "group_ref" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_entitlements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_sessions" (
    "id" TEXT NOT NULL,
    "desktop_id" TEXT NOT NULL,
    "vdi_user_id" TEXT NOT NULL,
    "portal_id" TEXT,
    "protocol" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),
    "client_ip" TEXT,
    "close_reason" TEXT,

    CONSTRAINT "vdi_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "vdi_pools_connection_id_idx" ON "vdi_pools"("connection_id");

CREATE UNIQUE INDEX "vdi_pools_tenant_id_name_key" ON "vdi_pools"("tenant_id", "name");

CREATE INDEX "vdi_desktops_assigned_vdi_user_id_idx" ON "vdi_desktops"("assigned_vdi_user_id");

CREATE UNIQUE INDEX "vdi_desktops_pool_id_vmid_key" ON "vdi_desktops"("pool_id", "vmid");

CREATE UNIQUE INDEX "vdi_entitlements_pool_id_vdi_user_id_key" ON "vdi_entitlements"("pool_id", "vdi_user_id");

CREATE UNIQUE INDEX "vdi_entitlements_pool_id_realm_id_group_ref_key" ON "vdi_entitlements"("pool_id", "realm_id", "group_ref");

CREATE INDEX "vdi_sessions_desktop_id_ended_at_idx" ON "vdi_sessions"("desktop_id", "ended_at");

CREATE INDEX "vdi_sessions_vdi_user_id_started_at_idx" ON "vdi_sessions"("vdi_user_id", "started_at");

CREATE INDEX "vdi_sessions_ended_at_last_seen_at_idx" ON "vdi_sessions"("ended_at", "last_seen_at");

ALTER TABLE "vdi_pools" ADD CONSTRAINT "vdi_pools_vdc_id_fkey" FOREIGN KEY ("vdc_id") REFERENCES "vdcs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_pools" ADD CONSTRAINT "vdi_pools_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "Connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_desktops" ADD CONSTRAINT "vdi_desktops_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "vdi_pools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_desktops" ADD CONSTRAINT "vdi_desktops_assigned_vdi_user_id_fkey" FOREIGN KEY ("assigned_vdi_user_id") REFERENCES "vdi_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "vdi_entitlements" ADD CONSTRAINT "vdi_entitlements_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "vdi_pools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_entitlements" ADD CONSTRAINT "vdi_entitlements_vdi_user_id_fkey" FOREIGN KEY ("vdi_user_id") REFERENCES "vdi_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_entitlements" ADD CONSTRAINT "vdi_entitlements_realm_id_fkey" FOREIGN KEY ("realm_id") REFERENCES "vdi_realms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_sessions" ADD CONSTRAINT "vdi_sessions_desktop_id_fkey" FOREIGN KEY ("desktop_id") REFERENCES "vdi_desktops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_sessions" ADD CONSTRAINT "vdi_sessions_vdi_user_id_fkey" FOREIGN KEY ("vdi_user_id") REFERENCES "vdi_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_entitlements" ADD CONSTRAINT "vdi_entitlements_user_xor_group" CHECK (("vdi_user_id" IS NULL) <> ("group_ref" IS NULL));

ALTER TABLE "vdi_entitlements" ADD CONSTRAINT "vdi_entitlements_group_has_realm" CHECK (("group_ref" IS NULL) = ("realm_id" IS NULL));
