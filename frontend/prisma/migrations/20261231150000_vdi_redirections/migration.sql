-- What may go in and out of the sessions of a pool, held by the portal. Everything, as so far, in a pool that exists.
ALTER TABLE "vdi_pools"
    ADD COLUMN "clipboard_to_desktop" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "clipboard_from_desktop" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "files_to_desktop" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "files_from_desktop" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "printing" BOOLEAN NOT NULL DEFAULT true,
    ADD CONSTRAINT "vdi_pools_files_need_clipboard_check" CHECK (("clipboard_to_desktop" OR NOT "files_to_desktop") AND ("clipboard_from_desktop" OR NOT "files_from_desktop"));
