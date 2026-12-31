-- roadmap#285: the browser sessions of the portals that were signed out, by the name the portal gives them, for as long as a copy of their cookie could be used.
CREATE TABLE "vdi_signed_out_sessions" (
    "id" TEXT NOT NULL,
    "vdi_user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vdi_signed_out_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "vdi_signed_out_sessions_vdi_user_id_idx" ON "vdi_signed_out_sessions"("vdi_user_id");

CREATE INDEX "vdi_signed_out_sessions_expires_at_idx" ON "vdi_signed_out_sessions"("expires_at");

ALTER TABLE "vdi_signed_out_sessions" ADD CONSTRAINT "vdi_signed_out_sessions_vdi_user_id_fkey" FOREIGN KEY ("vdi_user_id") REFERENCES "vdi_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
