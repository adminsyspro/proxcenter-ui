-- AlterTable
ALTER TABLE "kubernetes_clusters" ADD COLUMN "user_access_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "user_access_ttl_hours" INTEGER NOT NULL DEFAULT 8;

-- CreateTable
CREATE TABLE "k8s_user_accesses" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "cluster_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_email" TEXT NOT NULL,
    "service_account" TEXT NOT NULL,
    "grants" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'active',
    "last_error" TEXT,
    "issued_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_user_accesses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "k8s_user_accesses_cluster_id_user_id_key" ON "k8s_user_accesses"("cluster_id", "user_id");

-- CreateIndex
CREATE INDEX "k8s_user_accesses_tenant_id_idx" ON "k8s_user_accesses"("tenant_id");

-- CreateIndex
CREATE INDEX "k8s_user_accesses_user_id_idx" ON "k8s_user_accesses"("user_id");

-- AddForeignKey
ALTER TABLE "k8s_user_accesses" ADD CONSTRAINT "k8s_user_accesses_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
