-- AlterTable: existing projects keep their traffic as it is (isolation off).
ALTER TABLE "k8s_projects" ADD COLUMN "network_isolation" BOOLEAN NOT NULL DEFAULT false;
