-- roadmap#285: the addresses the desktops see a portal come from, the only ones they let in to Remote Desktop, and what was last written in each desktop.
ALTER TABLE "vdi_portals" ADD COLUMN "rdp_sources" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "vdi_desktops" ADD COLUMN "rdp_sources" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "rdp_sources_error" TEXT;
