-- Which Windows the copy said it is, client or server: the list of the preparations says so. Additive.
ALTER TABLE "vdi_template_builds" ADD COLUMN "system" TEXT;
