-- CreateTable
CREATE TABLE "k8s_helm_release_sources" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "cluster_id" TEXT NOT NULL,
    "namespace" TEXT NOT NULL,
    "release" TEXT NOT NULL,
    "source_type" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "chart" TEXT NOT NULL,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_helm_release_sources_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "k8s_helm_release_sources_cluster_id_namespace_release_key" ON "k8s_helm_release_sources"("cluster_id", "namespace", "release");

-- CreateIndex
CREATE INDEX "k8s_helm_release_sources_tenant_id_idx" ON "k8s_helm_release_sources"("tenant_id");

-- AddForeignKey
ALTER TABLE "k8s_helm_release_sources" ADD CONSTRAINT "k8s_helm_release_sources_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
