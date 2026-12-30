-- CreateTable
CREATE TABLE "k8s_velero_settings" (
    "cluster_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "operation_id" TEXT,
    "error" TEXT,
    "updated_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_velero_settings_pkey" PRIMARY KEY ("cluster_id")
);

-- CreateIndex
CREATE INDEX "k8s_velero_settings_tenant_id_idx" ON "k8s_velero_settings"("tenant_id");

-- CreateIndex
CREATE INDEX "k8s_velero_settings_target_id_idx" ON "k8s_velero_settings"("target_id");

-- AddForeignKey
ALTER TABLE "k8s_velero_settings" ADD CONSTRAINT "k8s_velero_settings_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "k8s_velero_settings" ADD CONSTRAINT "k8s_velero_settings_target_id_fkey" FOREIGN KEY ("target_id") REFERENCES "backup_targets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
