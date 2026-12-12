-- CreateTable
CREATE TABLE "k8s_projects" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "cluster_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "quota_cpu" TEXT,
    "quota_memory" TEXT,
    "quota_pods" INTEGER,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "k8s_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "k8s_project_namespaces" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "cluster_id" TEXT NOT NULL,
    "namespace" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "k8s_project_namespaces_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "k8s_projects_cluster_id_name_key" ON "k8s_projects"("cluster_id", "name");

-- CreateIndex
CREATE INDEX "k8s_projects_tenant_id_idx" ON "k8s_projects"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "k8s_project_namespaces_cluster_id_namespace_key" ON "k8s_project_namespaces"("cluster_id", "namespace");

-- CreateIndex
CREATE INDEX "k8s_project_namespaces_project_id_idx" ON "k8s_project_namespaces"("project_id");

-- AddForeignKey
ALTER TABLE "k8s_projects" ADD CONSTRAINT "k8s_projects_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "k8s_project_namespaces" ADD CONSTRAINT "k8s_project_namespaces_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "k8s_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
