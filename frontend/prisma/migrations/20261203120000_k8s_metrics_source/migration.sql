-- CreateTable
CREATE TABLE "k8s_metrics_sources" (
    "cluster_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL DEFAULT 'default',
    "mode" TEXT NOT NULL,
    "service_namespace" TEXT,
    "service_name" TEXT,
    "service_port" INTEGER,
    "external_url" TEXT,
    "token_enc" TEXT,
    "ca_data_pem" TEXT,
    "insecure_skip_tls_verify" BOOLEAN NOT NULL DEFAULT false,
    "matchers" TEXT,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_metrics_sources_pkey" PRIMARY KEY ("cluster_id")
);

-- CreateIndex
CREATE INDEX "k8s_metrics_sources_tenant_id_idx" ON "k8s_metrics_sources"("tenant_id");

-- AddForeignKey
ALTER TABLE "k8s_metrics_sources" ADD CONSTRAINT "k8s_metrics_sources_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
