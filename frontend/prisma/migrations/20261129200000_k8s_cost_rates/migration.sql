-- CreateTable
CREATE TABLE "k8s_cost_rates" (
    "cluster_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL DEFAULT 'default',
    "currency" TEXT NOT NULL,
    "cpu_hourly" DOUBLE PRECISION NOT NULL,
    "ram_gib_hourly" DOUBLE PRECISION NOT NULL,
    "storage_gib_hourly" DOUBLE PRECISION NOT NULL,
    "basis" JSONB,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_cost_rates_pkey" PRIMARY KEY ("cluster_id")
);

-- CreateIndex
CREATE INDEX "k8s_cost_rates_tenant_id_idx" ON "k8s_cost_rates"("tenant_id");

-- AddForeignKey
ALTER TABLE "k8s_cost_rates" ADD CONSTRAINT "k8s_cost_rates_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
