-- AlterTable
ALTER TABLE "kubernetes_clusters" ADD COLUMN     "member_load_balancer" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "member_node_port" BOOLEAN NOT NULL DEFAULT false;
