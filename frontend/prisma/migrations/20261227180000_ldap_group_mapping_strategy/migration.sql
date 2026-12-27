-- LDAP gains the strategy OIDC already has: how several matching group mapping
-- rows combine for one user (roadmap#59). Existing configurations keep the
-- first matching row, as before.
ALTER TABLE "ldap_config" ADD COLUMN "group_mapping_strategy" TEXT NOT NULL DEFAULT 'first_match';
