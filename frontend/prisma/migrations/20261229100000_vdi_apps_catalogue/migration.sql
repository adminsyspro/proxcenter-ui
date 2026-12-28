-- Published applications: the catalogue of a pool, who may open them, and the accounts on its servers. Additive.
ALTER TABLE "vdi_desktops" ADD COLUMN "apps_written_at" TIMESTAMP(3),
ADD COLUMN "published_apps" JSONB;

ALTER TABLE "vdi_sessions" ADD COLUMN "apps" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "server_account_id" TEXT;

CREATE TABLE "vdi_apps" (
    "id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "args" TEXT,
    "identity" TEXT,
    "icon" BYTEA,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_apps_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_app_entitlements" (
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "vdi_user_id" TEXT,
    "realm_id" TEXT,
    "group_ref" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_app_entitlements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_server_accounts" (
    "id" TEXT NOT NULL,
    "desktop_id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "sid" TEXT NOT NULL,
    "account_name" TEXT NOT NULL,
    "ours" BOOLEAN NOT NULL,
    "admitted_at" TIMESTAMP(3),
    "place_at" TIMESTAMP(3),
    "held_until" TIMESTAMP(3),
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vdi_server_accounts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vdi_server_account_users" (
    "account_id" TEXT NOT NULL,
    "vdi_user_id" TEXT NOT NULL,

    CONSTRAINT "vdi_server_account_users_pkey" PRIMARY KEY ("account_id","vdi_user_id")
);

CREATE UNIQUE INDEX "vdi_apps_alias_key" ON "vdi_apps"("alias");

CREATE UNIQUE INDEX "vdi_apps_pool_id_name_key" ON "vdi_apps"("pool_id", "name");

CREATE UNIQUE INDEX "vdi_app_entitlements_app_id_vdi_user_id_key" ON "vdi_app_entitlements"("app_id", "vdi_user_id");

CREATE UNIQUE INDEX "vdi_app_entitlements_app_id_realm_id_group_ref_key" ON "vdi_app_entitlements"("app_id", "realm_id", "group_ref");

CREATE UNIQUE INDEX "vdi_server_accounts_desktop_id_sid_key" ON "vdi_server_accounts"("desktop_id", "sid");

CREATE INDEX "vdi_server_account_users_vdi_user_id_idx" ON "vdi_server_account_users"("vdi_user_id");

ALTER TABLE "vdi_apps" ADD CONSTRAINT "vdi_apps_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "vdi_pools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_app_entitlements" ADD CONSTRAINT "vdi_app_entitlements_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "vdi_apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_app_entitlements" ADD CONSTRAINT "vdi_app_entitlements_vdi_user_id_fkey" FOREIGN KEY ("vdi_user_id") REFERENCES "vdi_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_app_entitlements" ADD CONSTRAINT "vdi_app_entitlements_realm_id_fkey" FOREIGN KEY ("realm_id") REFERENCES "vdi_realms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_server_accounts" ADD CONSTRAINT "vdi_server_accounts_desktop_id_fkey" FOREIGN KEY ("desktop_id") REFERENCES "vdi_desktops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_server_account_users" ADD CONSTRAINT "vdi_server_account_users_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "vdi_server_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_server_account_users" ADD CONSTRAINT "vdi_server_account_users_vdi_user_id_fkey" FOREIGN KEY ("vdi_user_id") REFERENCES "vdi_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "vdi_sessions" ADD CONSTRAINT "vdi_sessions_server_account_id_fkey" FOREIGN KEY ("server_account_id") REFERENCES "vdi_server_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;


ALTER TABLE "vdi_app_entitlements" ADD CONSTRAINT "vdi_app_entitlements_user_xor_group" CHECK (("vdi_user_id" IS NULL) <> ("group_ref" IS NULL));

ALTER TABLE "vdi_app_entitlements" ADD CONSTRAINT "vdi_app_entitlements_group_has_realm" CHECK (("group_ref" IS NULL) = ("realm_id" IS NULL));

-- One place for a person in a pool, whatever its server.
CREATE UNIQUE INDEX "vdi_server_accounts_pool_id_sid_place_key" ON "vdi_server_accounts"("pool_id", "sid") WHERE "place_at" IS NOT NULL;
