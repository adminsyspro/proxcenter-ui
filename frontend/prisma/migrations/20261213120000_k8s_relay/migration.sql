-- AlterTable
ALTER TABLE "kubernetes_clusters" ADD COLUMN     "relay_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "relay_retention_days" INTEGER NOT NULL DEFAULT 90,
ADD COLUMN     "relay_ttl_hours" INTEGER NOT NULL DEFAULT 8;

-- CreateTable
CREATE TABLE "k8s_relay_tokens" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "cluster_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_email" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "revoked_reason" TEXT,
    "revoked_by" TEXT,
    "last_used_at" TIMESTAMP(3),
    "last_ip" TEXT,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "last_call_at" TIMESTAMP(3),
    "client" TEXT,

    CONSTRAINT "k8s_relay_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "k8s_relay_tokens_token_hash_key" ON "k8s_relay_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "k8s_relay_tokens_cluster_id_user_id_idx" ON "k8s_relay_tokens"("cluster_id", "user_id");

-- CreateIndex
CREATE INDEX "k8s_relay_tokens_tenant_id_idx" ON "k8s_relay_tokens"("tenant_id");

-- CreateIndex
CREATE INDEX "k8s_relay_tokens_user_id_idx" ON "k8s_relay_tokens"("user_id");

-- AddForeignKey
ALTER TABLE "k8s_relay_tokens" ADD CONSTRAINT "k8s_relay_tokens_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "k8s_relay_tokens" ADD CONSTRAINT "k8s_relay_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "k8s_relay_streams" (
    "id" TEXT NOT NULL,
    "instance" TEXT NOT NULL,
    "token_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "cluster_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "resource" TEXT NOT NULL DEFAULT '',
    "namespace" TEXT NOT NULL DEFAULT '',
    "name" TEXT NOT NULL DEFAULT '',
    "client_ip" TEXT NOT NULL DEFAULT '',
    "user_agent" TEXT NOT NULL DEFAULT '',
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "k8s_relay_streams_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "k8s_relay_streams_cluster_id_idx" ON "k8s_relay_streams"("cluster_id");

-- CreateIndex
CREATE INDEX "k8s_relay_streams_token_id_idx" ON "k8s_relay_streams"("token_id");

-- CreateIndex
CREATE INDEX "k8s_relay_streams_last_seen_idx" ON "k8s_relay_streams"("last_seen");

-- AddForeignKey
ALTER TABLE "k8s_relay_streams" ADD CONSTRAINT "k8s_relay_streams_cluster_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "kubernetes_clusters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
