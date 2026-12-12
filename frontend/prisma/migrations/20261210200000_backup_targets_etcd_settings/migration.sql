-- CreateTable
CREATE TABLE "backup_targets" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "region" TEXT NOT NULL DEFAULT '',
    "folder" TEXT NOT NULL DEFAULT '',
    "insecure" BOOLEAN NOT NULL DEFAULT false,
    "skip_tls_verify" BOOLEAN NOT NULL DEFAULT false,
    "access_key" TEXT NOT NULL,
    "secret_key_enc" TEXT NOT NULL,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "backup_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "k8s_etcd_settings" (
    "cluster_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "schedule_cron" TEXT NOT NULL,
    "retention" INTEGER NOT NULL,
    "s3_retention" INTEGER NOT NULL DEFAULT 5,
    "target_id" TEXT,
    "updated_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_etcd_settings_pkey" PRIMARY KEY ("cluster_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "backup_targets_tenant_id_name_key" ON "backup_targets"("tenant_id", "name");

-- CreateIndex
CREATE INDEX "backup_targets_tenant_id_idx" ON "backup_targets"("tenant_id");

-- CreateIndex
CREATE INDEX "k8s_etcd_settings_tenant_id_idx" ON "k8s_etcd_settings"("tenant_id");

-- CreateIndex
CREATE INDEX "k8s_etcd_settings_target_id_idx" ON "k8s_etcd_settings"("target_id");

-- AddForeignKey
ALTER TABLE "k8s_etcd_settings" ADD CONSTRAINT "k8s_etcd_settings_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "k8s_etcd_settings" ADD CONSTRAINT "k8s_etcd_settings_target_id_fkey" FOREIGN KEY ("target_id") REFERENCES "backup_targets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
