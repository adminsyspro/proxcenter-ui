import { describe, it, expect, vi, beforeEach } from 'vitest'

import { syncLdapRoleAssignment } from './ldap'

function makeDb(overrides: Partial<Record<string, any>> = {}) {
  return {
    rbacRole: { findUnique: vi.fn().mockResolvedValue({ id: 'role_db' }) },
    rbacUserRole: {
      findFirst: vi.fn().mockResolvedValue(null),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn().mockResolvedValue({}),
    },
    $transaction: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as any
}

const membership = { add: vi.fn(async () => {}), remove: vi.fn(async () => {}) }

// A one-row first match mapping: the user is in its group when a role is resolved.
const params = ({ resolvedRoleId = null }: { resolvedRoleId?: string | null } = {}) => ({
  userId: 'u1',
  groups: resolvedRoleId ? ['mapped'] : [],
  config: {
    groupRoleMapping: [{ group: 'mapped', role: resolvedRoleId ?? 'role_db' }],
    groupMappingStrategy: 'first_match' as const,
    defaultRole: 'role_viewer',
  },
  now: new Date('2026-06-03T00:00:00Z'),
  newId: () => 'ldap_fixed',
  membership,
})

describe('syncLdapRoleAssignment (issue #383)', () => {
  let db: any
  beforeEach(() => {
    db = makeDb()
  })

  it('replaces the LDAP-managed row with the resolved role as an inherit assignment', async () => {
    await syncLdapRoleAssignment(db, params({ resolvedRoleId: 'role_db' }))

    // Only ldap_-owned rows are removed, never manual assignments.
    expect(db.rbacUserRole.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1', tenantId: 'default', id: { startsWith: 'ldap_' } },
    })
    const created = db.rbacUserRole.create.mock.calls[0][0].data
    expect(created.roleId).toBe('role_db')
    expect(created.scopeType).toBe('inherit')
    expect(created.id).toBe('ldap_fixed')
    expect(created.tenantId).toBe('default')
  })

  it('falls back to role_viewer when the resolved role does not exist', async () => {
    db = makeDb({ rbacRole: { findUnique: vi.fn().mockResolvedValue(null) } })
    await syncLdapRoleAssignment(db, params({ resolvedRoleId: 'role_ghost' }))
    const created = db.rbacUserRole.create.mock.calls[0][0].data
    expect(created.roleId).toBe('role_viewer')
    expect(created.scopeType).toBe('inherit')
  })

  it('assigns the default role on first login when no role exists (inherit)', async () => {
    await syncLdapRoleAssignment(db, params({ resolvedRoleId: null }))
    expect(db.rbacUserRole.deleteMany).not.toHaveBeenCalled()
    const created = db.rbacUserRole.create.mock.calls[0][0].data
    expect(created.roleId).toBe('role_viewer')
    expect(created.scopeType).toBe('inherit')
  })

  it('preserves an existing role when no LDAP group matches', async () => {
    db = makeDb({
      rbacUserRole: {
        findFirst: vi.fn().mockResolvedValue({ id: 'manual_1' }),
        deleteMany: vi.fn(),
        create: vi.fn(),
      },
    })
    await syncLdapRoleAssignment(db, params({ resolvedRoleId: null }))
    expect(db.rbacUserRole.create).not.toHaveBeenCalled()
    expect(db.rbacUserRole.deleteMany).not.toHaveBeenCalled()
  })
})

describe('syncLdapRoleAssignment — admin takeover from the Users dialog', () => {
  // Same ownership rule as OIDC: the Users dialog wipes the `ldap_` row along
  // with the rest, so its absence next to a standing assignment means an admin
  // now owns the role and a matching LDAP group must not re-add a second row.
  const makeDbWithRows = (providerRow: any, anyRow: any) =>
    makeDb({
      rbacUserRole: {
        findFirst: vi.fn(async (args: any) =>
          args?.where?.id?.startsWith ? providerRow : anyRow,
        ),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        create: vi.fn().mockResolvedValue({}),
      },
    })

  it('leaves a manually assigned role alone when the LDAP row is gone', async () => {
    const db = makeDbWithRows(null, { id: 'tenant_role_default_u1_abc123' })
    await syncLdapRoleAssignment(db, params({ resolvedRoleId: 'role_db' }))

    expect(db.rbacUserRole.deleteMany).not.toHaveBeenCalled()
    expect(db.rbacUserRole.create).not.toHaveBeenCalled()
  })

  it('still replaces the LDAP row while the directory owns it', async () => {
    const db = makeDbWithRows({ id: 'ldap_previous' }, { id: 'ldap_previous' })
    await syncLdapRoleAssignment(db, params({ resolvedRoleId: 'role_db' }))

    expect(db.rbacUserRole.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1', tenantId: 'default', id: { startsWith: 'ldap_' } },
    })
    expect(db.rbacUserRole.create.mock.calls[0][0].data.roleId).toBe('role_db')
  })
})

describe('syncLdapRoleAssignment: authoritative mapping (roadmap#59)', () => {
  type Row = { id: string; userId: string; roleId: string; tenantId: string; scopeType: string; scopeTarget: string | null; expiresAt: Date | null }

  /** A table small enough to hold the rows for real: what stays matters here, not the calls. */
  function tableDb(rows: Row[]) {
    const matches = (row: Row, where: any): boolean =>
      (where.userId === undefined || row.userId === where.userId) &&
      (where.tenantId === undefined || row.tenantId === where.tenantId) &&
      (where.id === undefined || row.id.startsWith(where.id.startsWith)) &&
      (where.OR === undefined || where.OR.some((o: any) => !o.id || row.id.startsWith(o.id.startsWith))) &&
      (where.NOT === undefined || !where.NOT.OR.some((o: any) => row.id.startsWith(o.id.startsWith)))
    return {
      rbacRole: { findUnique: vi.fn(async ({ where }: any) => ({ id: where.id, isSystem: true, tenantId: null })) },
      rbacUserRole: {
        findFirst: vi.fn(async ({ where }: any) => rows.find(r => matches(r, where)) ?? null),
        findMany: vi.fn(async ({ where }: any) => rows.filter(r => matches(r, where))),
        deleteMany: vi.fn(async ({ where }: any) => {
          for (const row of rows.filter(r => matches(r, where))) rows.splice(rows.indexOf(row), 1)
        }),
        create: vi.fn(async ({ data }: any) => { rows.push({ expiresAt: null, ...data }) }),
      },
      $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    } as any
  }

  const dn = (cn: string) => `CN=${cn},OU=Groups,DC=lab,DC=test`
  const perVm = [{ group: 'vm-*', role: 'role_vm_user', pattern: true as const, scope: 'tag' as const, target: '*' }]
  let n = 0
  const sync = (rows: Row[], groups: string[], groupRoleMapping: any[] = perVm, strategy: 'first_match' | 'cumulative' = 'cumulative') =>
    syncLdapRoleAssignment(tableDb(rows), {
      userId: 'u1', groups, membership, now: new Date('2026-12-27T00:00:00Z'), newId: () => `ldap_${n++}`,
      config: { groupRoleMapping, groupMappingStrategy: strategy, defaultRole: 'role_viewer' },
    })
  const held = (rows: Row[]) => rows.map(r => `${r.roleId}@${r.scopeType}:${r.scopeTarget ?? ''}`).sort()

  beforeEach(() => membership.remove.mockClear())

  it('grants one role per VM group from a single row, whatever the strategy', async () => {
    for (const strategy of ['first_match', 'cumulative'] as const) {
      const rows: Row[] = []
      await sync(rows, [dn('VM-Web01'), dn('vm-db01'), dn('staff')], perVm, strategy)
      expect(held(rows)).toEqual(['role_vm_user@tag:db01', 'role_vm_user@tag:web01'])
    }
  })

  it('takes a right back at the sign-in that follows leaving its group, the last one included', async () => {
    const rows: Row[] = []
    await sync(rows, [dn('vm-web01'), dn('vm-db01')])
    await sync(rows, [dn('vm-db01')])
    expect(held(rows)).toEqual(['role_vm_user@tag:db01'])
    await sync(rows, [dn('staff')])
    expect(held(rows)).toEqual([])
  })

  it('gives a newcomer in no mapped group nothing, not the default role on everything', async () => {
    const rows: Row[] = []
    await sync(rows, [dn('staff')])
    expect(rows).toEqual([])
  })

  it('leaves a manual role and its membership alone through every sync', async () => {
    const manual: Row = { id: 'assign_1', userId: 'u1', roleId: 'role_operator', tenantId: 'default', scopeType: 'global', scopeTarget: null, expiresAt: null }
    const rows: Row[] = [manual, { ...manual, id: 'ldap_old', roleId: 'role_vm_user', scopeType: 'tag', scopeTarget: 'web01' }]
    await sync(rows, [dn('vm-db01')])
    expect(held(rows)).toEqual(['role_operator@global:', 'role_vm_user@tag:db01'])
    await sync(rows, [])
    expect(rows).toEqual([manual])
    // Leaving the tenant would have deleted the manual role with the rest.
    expect(membership.remove).not.toHaveBeenCalled()
  })

  it('takes back the row the other directory left, which is no manual role', async () => {
    const left: Row = { id: 'oidc_old', userId: 'u1', roleId: 'role_operator', tenantId: 'default', scopeType: 'inherit', scopeTarget: null, expiresAt: null }
    const manual: Row = { ...left, id: 'assign_1', roleId: 'role_viewer' }
    for (const others of [[], [manual]]) {
      const rows: Row[] = [left, ...others, { ...left, id: 'ldap_old' }]
      membership.remove.mockClear()
      await sync(rows, [])
      expect(rows).toEqual(others)
      expect(membership.remove).toHaveBeenCalledTimes(others.length ? 0 : 1)
    }
  })

  it('leaves the tenant when no role is left there', async () => {
    const rows: Row[] = []
    await sync(rows, [dn('vm-web01')])
    await sync(rows, [])
    expect(membership.remove).toHaveBeenCalledWith('u1', 'default')
  })
})
