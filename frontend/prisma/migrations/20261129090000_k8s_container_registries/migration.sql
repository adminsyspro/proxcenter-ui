-- CreateEnum
CREATE TYPE "ContainerRegistryKind" AS ENUM ('generic', 'harbor', 'gitlab', 'ghcr', 'dockerhub');

-- CreateTable
CREATE TABLE "container_registries" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "ContainerRegistryKind" NOT NULL,
    "api_url" TEXT NOT NULL,
    "registry_host" TEXT NOT NULL,
    "namespace" TEXT,
    "username" TEXT,
    "secret_enc" TEXT,
    "ca_data_pem" TEXT,
    "insecure_skip_tls_verify" BOOLEAN NOT NULL DEFAULT false,
    "last_check_at" TIMESTAMP(3),
    "last_check_ok" BOOLEAN,
    "last_check_error" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "container_registries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "container_registries_tenant_id_idx" ON "container_registries"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "container_registries_tenant_id_name_key" ON "container_registries"("tenant_id", "name");
