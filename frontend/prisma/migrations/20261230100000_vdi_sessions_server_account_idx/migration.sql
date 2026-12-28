-- Deleting accounts clears them in their sessions, under the lock of the places. Additive.
CREATE INDEX "vdi_sessions_server_account_id_idx" ON "vdi_sessions"("server_account_id");
