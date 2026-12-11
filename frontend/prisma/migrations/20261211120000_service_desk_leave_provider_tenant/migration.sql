DELETE FROM "user_tenants" ut
WHERE ut."tenant_id" = 'default'
  AND EXISTS (
    SELECT 1 FROM "rbac_user_roles" ur
    JOIN "rbac_roles" r ON r."id" = ur."role_id"
    WHERE ur."user_id" = ut."user_id"
      AND r."audience" = 'service_desk'
      AND ur."tenant_id" <> 'default'
      AND (ur."expires_at" IS NULL OR ur."expires_at" > now())
  )
  AND NOT EXISTS (
    SELECT 1 FROM "rbac_user_roles" ur
    WHERE ur."user_id" = ut."user_id"
      AND (ur."tenant_id" = 'default' OR ur."role_id" = 'role_super_admin')
      AND (ur."expires_at" IS NULL OR ur."expires_at" > now())
  )
  AND NOT EXISTS (
    SELECT 1 FROM "rbac_user_permissions" up
    WHERE up."user_id" = ut."user_id"
      AND up."tenant_id" = 'default'
      AND (up."expires_at" IS NULL OR up."expires_at" > now())
  )
  AND EXISTS (
    SELECT 1 FROM "user_tenants" other
    WHERE other."user_id" = ut."user_id" AND other."tenant_id" <> 'default'
  );

UPDATE "user_tenants" ut
SET "is_default" = true
WHERE NOT EXISTS (
    SELECT 1 FROM "user_tenants" d WHERE d."user_id" = ut."user_id" AND d."is_default"
  )
  AND EXISTS (
    SELECT 1 FROM "rbac_user_roles" ur
    JOIN "rbac_roles" r ON r."id" = ur."role_id"
    WHERE ur."user_id" = ut."user_id"
      AND r."audience" = 'service_desk'
      AND ur."tenant_id" <> 'default'
      AND (ur."expires_at" IS NULL OR ur."expires_at" > now())
  )
  AND ut."tenant_id" = (
    SELECT o."tenant_id" FROM "user_tenants" o
    WHERE o."user_id" = ut."user_id"
    ORDER BY o."joined_at", o."tenant_id"
    LIMIT 1
  );
