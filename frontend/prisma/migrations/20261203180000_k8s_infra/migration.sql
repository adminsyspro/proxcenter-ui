-- CreateTable
CREATE TABLE "k8s_infra_bricks" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL DEFAULT 'default',
    "cluster_id" TEXT,
    "run_id" TEXT,
    "brick" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "options" JSONB NOT NULL DEFAULT '{}',
    "operation_id" TEXT,
    "version" TEXT,
    "error" TEXT,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_infra_bricks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "k8s_csi_identities" (
    "cluster_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL DEFAULT 'default',
    "connection_id" TEXT NOT NULL,
    "pve_user" TEXT NOT NULL,
    "token_id" TEXT NOT NULL,
    "token_enc" TEXT,
    "managed" BOOLEAN NOT NULL DEFAULT true,
    "storages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "vmids" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_csi_identities_pkey" PRIMARY KEY ("cluster_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "k8s_infra_bricks_cluster_id_brick_key" ON "k8s_infra_bricks"("cluster_id", "brick");

-- CreateIndex
CREATE INDEX "k8s_infra_bricks_run_id_idx" ON "k8s_infra_bricks"("run_id");

-- CreateIndex
CREATE INDEX "k8s_infra_bricks_tenant_id_idx" ON "k8s_infra_bricks"("tenant_id");

-- CreateIndex
CREATE INDEX "k8s_csi_identities_tenant_id_idx" ON "k8s_csi_identities"("tenant_id");

-- AddForeignKey
ALTER TABLE "k8s_infra_bricks" ADD CONSTRAINT "k8s_infra_bricks_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "k8s_csi_identities" ADD CONSTRAINT "k8s_csi_identities_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
