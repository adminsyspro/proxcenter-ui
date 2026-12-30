-- CreateTable
CREATE TABLE "k8s_user_access_limits" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "cluster_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "limit" TEXT NOT NULL,
    "set_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_user_access_limits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "k8s_user_access_limits_cluster_id_user_id_key" ON "k8s_user_access_limits"("cluster_id", "user_id");

-- CreateIndex
CREATE INDEX "k8s_user_access_limits_tenant_id_idx" ON "k8s_user_access_limits"("tenant_id");

-- CreateIndex
CREATE INDEX "k8s_user_access_limits_user_id_idx" ON "k8s_user_access_limits"("user_id");

-- AddForeignKey
ALTER TABLE "k8s_user_access_limits" ADD CONSTRAINT "k8s_user_access_limits_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "k8s_user_access_limits" ADD CONSTRAINT "k8s_user_access_limits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
