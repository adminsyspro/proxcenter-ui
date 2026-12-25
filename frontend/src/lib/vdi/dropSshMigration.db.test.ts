/**
 * roadmap#285: what the vdi_drop_ssh migration does to the rows it finds. The
 * columns it drops are put back in a transaction, the whole file runs again on
 * rows from before it, and everything is rolled back.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { testSchema } from '@/__tests__/setup/prisma-test'

const MIGRATION = readFileSync(join(__dirname, '../../../prisma/migrations/20261225100000_vdi_drop_ssh/migration.sql'), 'utf8')
const KEY = 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8'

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
const pool = (id: string, protocols: string[], over = {}) => insert('vdi_pools', {
  id, tenant_id: 'mig', connection_id: 'c-mig', name: id, template_vmid: 100, template_node: 'pve1', name_pattern: 'v-{n}', min_size: 0, max_size: 9, spare_count: 0, protocols, updated_at: NOW, ...over,
})
const desktop = (id: string, state: string, over = {}) => insert('vdi_desktops', { id, pool_id: 'both', vmid: ++vmid, node: 'pve1', name: id, state, updated_at: NOW, ...over })
const session = (id: string, desktopId: string, protocol: string, over = {}) => insert('vdi_sessions', { id, desktop_id: desktopId, vdi_user_id: 'u1', protocol, ...over })

beforeEach(async () => {
  await db.query('BEGIN')
  await db.query(`SET LOCAL search_path TO "${testSchema}"`)
  await db.query(`ALTER TABLE "vdi_pools" ADD COLUMN "ssh_port" INTEGER NOT NULL DEFAULT 22;
    ALTER TABLE "vdi_desktops" ADD COLUMN "ssh_host_key" TEXT, ADD COLUMN "ssh_host_key_source" TEXT, ADD COLUMN "host_key_step" TEXT, ADD COLUMN "host_key_step_at" TIMESTAMP(3);`)
  // Rows other test files left; they come back with the rollback.
  await db.query('TRUNCATE "vdi_sessions", "vdi_entitlements", "vdi_desktops", "vdi_pools", "vdi_users", "vdi_realms" CASCADE')
  await insert('tenants', { id: 'mig', slug: 'mig', name: 'mig', operating_model: 'msp', created_at: NOW, updated_at: NOW })
  await insert('Connection', { id: 'c-mig', tenant_id: 'mig', name: 'mig', type: 'pve', baseUrl: 'https://mig:8006', apiTokenEnc: 'x', updatedAt: NOW })
  await insert('vdi_realms', { id: 'r-mig', tenant_id: 'mig', kind: 'ldap', name: 'mig', updated_at: NOW })
  await insert('vdi_users', { id: 'u1', realm_id: 'r-mig', tenant_id: 'mig', subject: 'u1', email: 'u1@x.test', updated_at: NOW })
  await pool('both', ['novnc', 'ssh'])
})
afterEach(() => db.query('ROLLBACK'))

describe('migration vdi_drop_ssh', () => {
  it('takes ssh out of the pools, and gives noVNC to one that had nothing else', async () => {
    await pool('only', ['ssh'], { last_error: 'host_key_missing' })
    await pool('other', ['spice'], { last_error: 'template_missing', desktop_networks: ['10.42.0.224/27'] })
    await db.query(MIGRATION)
    expect((await one('vdi_pools', 'both')).protocols).toEqual(['novnc'])
    expect(await one('vdi_pools', 'only')).toMatchObject({ protocols: ['novnc'], last_error: null })
    expect(await one('vdi_pools', 'other')).toMatchObject({ protocols: ['spice'], last_error: 'template_missing', desktop_networks: ['10.42.0.224/27'] })
  })

  it('sets a default protocol ssh back to automatic, and touches no other preference', async () => {
    const prefs = { ssh: { favorites: ['p1'], defaultProtocol: 'ssh' }, spice: { favorites: [], defaultProtocol: 'spice' }, none: null }
    for (const [id, p] of Object.entries(prefs)) {
      await insert('vdi_users', { id, realm_id: 'r-mig', tenant_id: 'mig', subject: id, email: `${id}@x.test`, updated_at: NOW, preferences: p && JSON.stringify(p) })
    }
    await db.query(MIGRATION)
    expect((await one('vdi_users', 'ssh')).preferences).toEqual({ favorites: ['p1'], defaultProtocol: null })
    expect((await one('vdi_users', 'spice')).preferences).toEqual(prefs.spice)
    expect((await one('vdi_users', 'none')).preferences).toBeNull()
  })

  it('leaves no desktop in a key step or a key error, and leaves the others as they are', async () => {
    const at = { host_key_step_at: NOW }
    for (const step of ['boot', 'read', 'stop']) await desktop(step, 'provisioning', { host_key_step: step, attempts: 2, ...at })
    for (const code of ['host_key_timeout', 'host_key_missing']) await desktop(code, 'error', { error: code, attempts: 3 })
    await desktop('step-error', 'error', { host_key_step: 'stop', error: 'whatever', ...at })
    await desktop('cloning', 'provisioning')
    await desktop('clone-failed', 'error', { error: 'clone_failed' })
    await desktop('hostXkeyX', 'error', { error: 'hostXkeyX' })
    await desktop('going', 'deleting', { host_key_step: 'read', ...at })
    await desktop('free', 'ready', { ssh_host_key: KEY, ssh_host_key_source: 'provisioning' })
    await desktop('mine', 'assigned', { assigned_vdi_user_id: 'u1', ssh_host_key: KEY, ssh_host_key_source: 'first_use' })
    await db.query(MIGRATION)
    for (const id of ['boot', 'read', 'stop', 'host_key_timeout', 'host_key_missing', 'step-error']) {
      expect(await one('vdi_desktops', id), id).toMatchObject({ state: 'error', error: 'vm_missing', attempts: 0 })
    }
    const kept: any[] = []
    for (const id of ['cloning', 'clone-failed', 'hostXkeyX', 'going', 'free', 'mine']) kept.push(await one('vdi_desktops', id))
    expect(kept.map(d => [d.state, d.error])).toEqual([
      ['provisioning', null], ['error', 'clone_failed'], ['error', 'hostXkeyX'], ['deleting', null], ['ready', null], ['assigned', null],
    ])
    expect(kept[5].assigned_vdi_user_id).toBe('u1')
  })

  it('ends the open ssh sessions and gives their desktops back, but not one still used by another session', async () => {
    for (const id of ['alone', 'shared', 'novnc']) await desktop(id, 'in_use', { assigned_vdi_user_id: 'u1' })
    await desktop('old', 'assigned', { assigned_vdi_user_id: 'u1' })
    await session('s-alone', 'alone', 'ssh')
    await session('s-shared-ssh', 'shared', 'ssh')
    await session('s-shared-spice', 'shared', 'spice')
    await session('s-novnc', 'novnc', 'novnc')
    await session('s-old', 'old', 'ssh', { ended_at: NOW, close_reason: 'host_key_changed' })
    const before = await one('vdi_sessions', 's-old')
    await db.query(MIGRATION)
    for (const id of ['s-alone', 's-shared-ssh']) expect(await one('vdi_sessions', id), id).toMatchObject({ close_reason: 'closed', ended_at: expect.any(Date) })
    for (const id of ['s-shared-spice', 's-novnc']) expect(await one('vdi_sessions', id), id).toMatchObject({ close_reason: null, ended_at: null })
    // The history keeps what it said.
    expect(await one('vdi_sessions', 's-old')).toEqual(before)
    expect(await one('vdi_desktops', 'alone')).toMatchObject({ state: 'assigned', assigned_vdi_user_id: 'u1', last_session_end_at: expect.any(Date) })
    expect((await one('vdi_desktops', 'shared')).state).toBe('in_use')
    expect((await one('vdi_desktops', 'novnc')).state).toBe('in_use')
    expect((await one('vdi_desktops', 'old')).last_session_end_at).toBeNull()
  })

  it('drops the columns of SSH and keeps the networks of the desktops', async () => {
    await db.query(MIGRATION)
    const { rows } = await db.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name IN (\'vdi_pools\', \'vdi_desktops\')', [testSchema])
    const names = rows.map(r => r.column_name)
    expect(names.filter(n => /ssh|host_key/.test(n))).toEqual([])
    expect(names).toContain('desktop_networks')
  })
})
