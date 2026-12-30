/**
 * roadmap#285: what the vdi_template_versions migration does to the rows it finds.
 * In a transaction, what it creates is taken away, the whole file runs again on rows
 * from before it, and everything is rolled back.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { testSchema } from '@/__tests__/setup/prisma-test'

const MIGRATION = readFileSync(join(__dirname, '../../../prisma/migrations/20261231120000_vdi_template_versions/migration.sql'), 'utf8')

const db = new pg.Client({ connectionString: readFileSync(join(__dirname, '../../../.test-dsn'), 'utf8').trim() })
beforeAll(() => db.connect())
afterAll(() => db.end())

const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return db.query(`INSERT INTO "${table}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))
}
const one = async (table: string, id: string) => (await db.query(`SELECT * FROM "${table}" WHERE id = $1`, [id])).rows[0]
const BEFORE = new Date('2026-12-20T10:00:00Z')
const DONE = new Date('2026-12-20T10:20:00Z')
const build = (id: string, step: string, over = {}) => insert('vdi_template_builds', {
  id, tenant_id: 'mig', connection_id: 'c-mig', source_vmid: 100, source_node: 'pve1', vmid: 200, node: 'pve1', name: `tpl-${id}`, step, step_at: DONE, created_by: 'u', created_at: BEFORE, ...over,
})

beforeEach(async () => {
  await db.query('BEGIN')
  await db.query(`SET LOCAL search_path TO "${testSchema}"`)
  // Rows other test files left; they come back with the rollback.
  await db.query('TRUNCATE "vdi_template_builds", "vdi_templates", "vdi_desktops", "vdi_pools" CASCADE')
  await db.query(`DROP TABLE "vdi_pool_updates";
    ALTER TABLE "vdi_desktops" DROP COLUMN "template_vmid", DROP COLUMN "update_id", DROP COLUMN "sign_out_at";
    ALTER TABLE "vdi_template_builds" DROP COLUMN "template_id", DROP COLUMN "version", DROP COLUMN "system_name", DROP COLUMN "cores", DROP COLUMN "memory_mb", DROP COLUMN "finished_at";
    DROP TABLE "vdi_templates"`)
  await insert('tenants', { id: 'mig', slug: 'mig', name: 'mig', operating_model: 'msp', created_at: BEFORE, updated_at: BEFORE })
  await insert('Connection', { id: 'c-mig', tenant_id: 'mig', name: 'mig', type: 'pve', baseUrl: 'https://mig:8006', apiTokenEnc: 'x', updatedAt: BEFORE })
})
afterEach(() => db.query('ROLLBACK'))

describe('migration vdi_template_versions', () => {
  it('makes of each build the first version of a template of its own, which takes its note', async () => {
    await build('b1', 'done', { note: 'Office 2024', vdc_id: 'v1' })
    await build('b2', 'error', { vmid: 201 })
    await db.query(MIGRATION)
    expect(await one('vdi_templates', 'b1')).toMatchObject({ tenant_id: 'mig', vdc_id: 'v1', connection_id: 'c-mig', name: 'tpl-b1', note: 'Office 2024', created_at: BEFORE })
    expect(await one('vdi_template_builds', 'b1')).toMatchObject({ template_id: 'b1', version: 1, note: null, finished_at: DONE, system_name: null, cores: null })
    expect(await one('vdi_templates', 'b2')).toMatchObject({ name: 'tpl-b2', note: null })
    expect(await one('vdi_template_builds', 'b2')).toMatchObject({ template_id: 'b2', version: 1, finished_at: null })
  })

  it('says of each desktop which template it was cloned from', async () => {
    for (const [id, vmid] of [['p1', 200], ['p2', 300]] as const) {
      await insert('vdi_pools', { id, tenant_id: 'mig', connection_id: 'c-mig', name: id, template_vmid: vmid, template_node: 'pve1', name_pattern: 'v-{n}', min_size: 0, max_size: 9, spare_count: 0 })
      await insert('vdi_desktops', { id: `d-${id}`, pool_id: id, vmid: vmid + 1, node: 'pve1', name: `v-${id}`, state: 'ready' })
    }
    await db.query(MIGRATION)
    expect((await one('vdi_desktops', 'd-p1')).template_vmid).toBe(200)
    expect((await one('vdi_desktops', 'd-p2')).template_vmid).toBe(300)
  })
})
