/**
 * roadmap#285: what the vdi_rdp_only migration does to the rows it finds. In a
 * transaction, the default it changes is put back, the whole file runs again on
 * rows from before it, and everything is rolled back.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { testSchema } from '@/__tests__/setup/prisma-test'

const MIGRATION = readFileSync(join(__dirname, '../../../prisma/migrations/20261227100000_vdi_rdp_only/migration.sql'), 'utf8')

const db = new pg.Client({ connectionString: readFileSync(join(__dirname, '../../../.test-dsn'), 'utf8').trim() })
beforeAll(() => db.connect())
afterAll(() => db.end())

const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return db.query(`INSERT INTO "${table}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))
}
const one = async (table: string, id: string) => (await db.query(`SELECT * FROM "${table}" WHERE id = $1`, [id])).rows[0]
const NOW = new Date('2026-12-20T10:00:00Z')
let vmid = 0
/** Without `protocols`: the default of the column. */
const pool = (id: string, protocols?: string[], over = {}) => insert('vdi_pools', {
  id, tenant_id: 'mig', connection_id: 'c-mig', name: id, template_vmid: 100, template_node: 'pve1', name_pattern: 'v-{n}', min_size: 0, max_size: 9, spare_count: 0, updated_at: NOW,
  ...(protocols && { protocols }), ...over,
})
const desktop = (id: string, state: string, over = {}) => insert('vdi_desktops', { id, pool_id: 'both', vmid: ++vmid, node: 'pve1', name: id, state, updated_at: NOW, ...over })
const session = (id: string, desktopId: string, protocol: string, over = {}) => insert('vdi_sessions', { id, desktop_id: desktopId, vdi_user_id: 'u1', protocol, ...over })

beforeEach(async () => {
  await db.query('BEGIN')
  await db.query(`SET LOCAL search_path TO "${testSchema}"`)
  await db.query(`ALTER TABLE "vdi_pools" ALTER COLUMN "protocols" SET DEFAULT ARRAY['novnc', 'spice']::TEXT[]`)
  // Rows other test files left; they come back with the rollback.
  await db.query('TRUNCATE "vdi_sessions", "vdi_entitlements", "vdi_desktops", "vdi_pools", "vdi_users", "vdi_realms" CASCADE')
  await insert('tenants', { id: 'mig', slug: 'mig', name: 'mig', operating_model: 'msp', created_at: NOW, updated_at: NOW })
  await insert('Connection', { id: 'c-mig', tenant_id: 'mig', name: 'mig', type: 'pve', baseUrl: 'https://mig:8006', apiTokenEnc: 'x', updatedAt: NOW })
  await insert('vdi_realms', { id: 'r-mig', tenant_id: 'mig', kind: 'ldap', name: 'mig', updated_at: NOW })
  await insert('vdi_users', { id: 'u1', realm_id: 'r-mig', tenant_id: 'mig', subject: 'u1', email: 'u1@x.test', updated_at: NOW })
  await pool('both', ['novnc', 'spice'])
})
afterEach(() => db.query('ROLLBACK'))

describe('migration vdi_rdp_only', () => {
  it('leaves RDP to the pools that had it and nothing to the others, their networks untouched', async () => {
    await pool('mixed', ['rdp', 'novnc'], { desktop_networks: ['10.42.0.224/27'] })
    await pool('rdp', ['rdp'], { desktop_networks: ['10.42.0.0/24'] })
    await pool('vnc', ['novnc'], { desktop_networks: ['10.7.0.0/25'] })
    await db.query(MIGRATION)
    expect(await one('vdi_pools', 'both')).toMatchObject({ protocols: [], desktop_networks: [] })
    expect(await one('vdi_pools', 'mixed')).toMatchObject({ protocols: ['rdp'], desktop_networks: ['10.42.0.224/27'] })
    expect(await one('vdi_pools', 'rdp')).toMatchObject({ protocols: ['rdp'], desktop_networks: ['10.42.0.0/24'] })
    expect(await one('vdi_pools', 'vnc')).toMatchObject({ protocols: [], desktop_networks: ['10.7.0.0/25'] })
  })

  it('gives RDP to a pool written without protocols from now on', async () => {
    await db.query(MIGRATION)
    await pool('later')
    expect((await one('vdi_pools', 'later')).protocols).toEqual(['rdp'])
  })

  it('takes the default protocol out of the preferences, and touches nothing else in them', async () => {
    const prefs = {
      spice: { favorites: ['p1'], defaultProtocol: 'spice' },
      auto: { favorites: [], view: 'tiles', defaultProtocol: null },
      without: { favorites: ['p2'] },
      none: null,
    }
    for (const [id, p] of Object.entries(prefs)) {
      await insert('vdi_users', { id, realm_id: 'r-mig', tenant_id: 'mig', subject: id, email: `${id}@x.test`, updated_at: NOW, preferences: p && JSON.stringify(p) })
    }
    await db.query(MIGRATION)
    expect((await one('vdi_users', 'spice')).preferences).toEqual({ favorites: ['p1'] })
    expect((await one('vdi_users', 'auto')).preferences).toEqual({ favorites: [], view: 'tiles' })
    expect((await one('vdi_users', 'without')).preferences).toEqual({ favorites: ['p2'] })
    expect((await one('vdi_users', 'none')).preferences).toBeNull()
  })

  it('ends the open noVNC and SPICE sessions and gives their desktops back, but not one still used over RDP', async () => {
    for (const id of ['spice', 'twice', 'shared', 'rdp']) await desktop(id, 'in_use', { assigned_vdi_user_id: 'u1' })
    await desktop('old', 'assigned', { assigned_vdi_user_id: 'u1' })
    await session('s-spice', 'spice', 'spice')
    await session('s-twice-novnc', 'twice', 'novnc')
    await session('s-twice-spice', 'twice', 'spice')
    await session('s-shared-novnc', 'shared', 'novnc')
    await session('s-shared-rdp', 'shared', 'rdp')
    await session('s-rdp', 'rdp', 'rdp')
    await session('s-old', 'old', 'novnc', { ended_at: NOW, close_reason: 'replaced' })
    const before = await one('vdi_sessions', 's-old')
    await db.query(MIGRATION)
    for (const id of ['s-spice', 's-twice-novnc', 's-twice-spice', 's-shared-novnc']) {
      expect(await one('vdi_sessions', id), id).toMatchObject({ close_reason: 'closed', ended_at: expect.any(Date) })
    }
    for (const id of ['s-shared-rdp', 's-rdp']) expect(await one('vdi_sessions', id), id).toMatchObject({ close_reason: null, ended_at: null })
    // The history keeps what it said.
    expect(await one('vdi_sessions', 's-old')).toEqual(before)
    expect((await one('vdi_sessions', 's-spice')).protocol).toBe('spice')
    for (const id of ['spice', 'twice']) {
      expect(await one('vdi_desktops', id), id).toMatchObject({ state: 'assigned', assigned_vdi_user_id: 'u1', last_session_end_at: expect.any(Date) })
    }
    for (const id of ['shared', 'rdp']) expect((await one('vdi_desktops', id)).state, id).toBe('in_use')
    expect((await one('vdi_desktops', 'old')).last_session_end_at).toBeNull()
  })
})
