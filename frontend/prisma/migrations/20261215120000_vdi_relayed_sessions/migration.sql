ALTER TABLE "vdi_pools" ADD COLUMN "ssh_port" INTEGER NOT NULL DEFAULT 22;

ALTER TABLE "vdi_desktops" ADD COLUMN "ssh_host_key" TEXT;
