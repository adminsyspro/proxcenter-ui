-- roadmap#285: an address finds the domain account of a user only where an administrator says that the addresses of the realm can be trusted, and the identity provider does not say otherwise.
ALTER TABLE "vdi_realms" ADD COLUMN "emails_verified" BOOLEAN NOT NULL DEFAULT false;
-- Null: the provider says nothing of it. False for those who have not signed in since: their portal was not asked.
ALTER TABLE "vdi_users" ADD COLUMN "email_verified" BOOLEAN DEFAULT false;
