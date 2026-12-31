-- roadmap#285: a desktop was asked to let in other addresses and did not confirm it: what it lets in is not known until it does.
ALTER TABLE "vdi_desktops" ADD COLUMN "rdp_sources_unsure" BOOLEAN NOT NULL DEFAULT false;
