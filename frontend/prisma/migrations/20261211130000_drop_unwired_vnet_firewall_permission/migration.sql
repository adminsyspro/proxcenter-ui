DELETE FROM "rbac_permissions" WHERE "id" = 'sdn.vnet.firewall';

UPDATE "rbac_permissions"
SET "description" = 'Edit VNet description and DNS servers (the firewall switch stays with the provider)'
WHERE "id" = 'sdn.vnet.edit';
