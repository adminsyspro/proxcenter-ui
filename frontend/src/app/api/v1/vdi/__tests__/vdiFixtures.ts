// Shared fixtures of the VDI route tests (roadmap#285): rows in the test
// schema, the caller injected through the guard, PVE and the inventory faked.
import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

// Set before the routes are loaded: no orchestrator of the machine answers for the licence.
process.env.ORCHESTRATOR_URL = 'http://127.0.0.1:4'

export const NOW = new Date('2026-12-01T10:00:00Z')

export const access = {
  user: { id: 'admin', tenantId: 'default' } as { id: string; tenantId: string },
  denied: null as Response | null,
}

/** Who the RBAC helpers see: the caller of the routes. */
export const principal = async () => ({ ok: true, principal: { kind: 'session', userId: access.user.id, tenantId: access.user.tenantId } })

/** Rights of the caller, real rows: global unless a scope is given. Those of every caller go first. */
export async function grant(permissions: string[], scopeType = 'global', scopeTarget: string | null = null) {
  const { id: userId, tenantId } = access.user
  await prismaTest.user.upsert({ where: { id: userId }, update: {}, create: { id: userId, email: `${userId}@x.test`, createdAt: NOW, updatedAt: NOW } })
  for (const name of permissions) {
    const { id: permissionId } = await prismaTest.rbacPermission.upsert({ where: { name }, update: {}, create: { id: name, name, category: 'vdi' } })
    const id = `${userId}:${tenantId}:${name}:${scopeType}:${scopeTarget}`
    await prismaTest.rbacUserPermission.create({ data: { id, userId, tenantId, permissionId, scopeType, scopeTarget, grantedAt: NOW } })
  }
}

export const noRights = () => prismaTest.rbacUserPermission.deleteMany({ where: { userId: access.user.id } })

export const guests = new Map<number, any>()

export async function resetVdi() {
  access.user = { id: 'admin', tenantId: 'default' }
  access.denied = null
  guests.clear()
  guests.set(28600, { node: 'pve1', status: 'stopped', template: true, type: 'qemu', pool: null })
  guests.set(28700, { node: 'pve1', status: 'stopped', template: true, type: 'qemu', pool: 'vdc-msp-pool' })
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms', 'vdi_domain_tenants', 'vdi_domains'])
  await prismaTest.vdc.deleteMany({})
  await prismaTest.vdiTenantNetworks.deleteMany({})
  await prismaTest.tenant.upsert({ where: { id: 'default' }, update: {}, create: { id: 'default', name: 'Default', slug: 'default', createdAt: NOW, updatedAt: NOW } as any })
  await prismaTest.tenant.upsert({ where: { id: 'msp' }, update: { operatingModel: 'iaas' }, create: { id: 'msp', name: 'MSP', slug: 'msp', operatingModel: 'iaas', createdAt: NOW, updatedAt: NOW } as any })
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE-PROD', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  // Other DB test files create 'c1' too, under another name.
  await prismaTest.connection.update({ where: { id: 'c1' }, data: { name: 'PVE-PROD', tenantId: 'default' } })
  await prismaTest.vdc.create({ data: { id: 'vdc-msp', tenantId: 'msp', name: 'MSP-vDC', slug: 'msp-vdc', connectionId: 'c1', pvePoolName: 'vdc-msp-pool' } as any })
  await prismaTest.vdiRealm.create({ data: { id: 'r-default', tenantId: 'default', kind: 'ldap', name: 'corp', emailsVerified: true } })
  await prismaTest.vdiRealm.create({ data: { id: 'r-msp', tenantId: 'msp', kind: 'oidc', name: 'msp-idp' } })
  for (const [id, tenantId, realmId] of [['alice', 'default', 'r-default'], ['bob', 'default', 'r-default'], ['mspuser', 'msp', 'r-msp']]) {
    await prismaTest.vdiUser.create({ data: { id, realmId, tenantId, subject: id, email: `${id}@x.test`, emailVerified: null, displayName: id.toUpperCase() } })
  }
}

export function pool(over: Record<string, unknown> = {}) {
  return prismaTest.vdiPool.create({
    data: { id: 'p1', tenantId: 'default', connectionId: 'c1', name: 'sales', templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-sales-{n}', minSize: 1, maxSize: 3, spareCount: 1, ...over } as any,
  })
}

export function desktop(id: string, vmid: number, state = 'ready', over: Record<string, unknown> = {}) {
  return prismaTest.vdiDesktop.create({ data: { id, poolId: 'p1', vmid, node: 'pve1', name: `vdi-sales-${vmid - 28600}`, state, ...over } as any })
}
