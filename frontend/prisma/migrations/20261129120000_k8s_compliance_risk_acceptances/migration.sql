-- CreateTable
CREATE TABLE "k8s_compliance_risk_acceptances" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL DEFAULT 'default',
    "cluster_id" TEXT NOT NULL,
    "check_id" TEXT NOT NULL,
    "justification" TEXT NOT NULL,
    "accepted_by" TEXT NOT NULL,
    "accepted_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3),

    CONSTRAINT "k8s_compliance_risk_acceptances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "k8s_compliance_risk_acceptances_tenant_id_idx" ON "k8s_compliance_risk_acceptances"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "k8s_compliance_risk_acceptances_tenant_id_cluster_id_check_id_key" ON "k8s_compliance_risk_acceptances"("tenant_id", "cluster_id", "check_id");

-- AddForeignKey
ALTER TABLE "k8s_compliance_risk_acceptances" ADD CONSTRAINT "k8s_compliance_risk_acceptances_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
