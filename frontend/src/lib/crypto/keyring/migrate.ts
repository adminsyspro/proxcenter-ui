// Moves the stored secrets of the frontend's tables to the active data key
// (roadmap#311). Each value is rewritten only if it still holds what was read
// (optimistic update), so concurrent runs, on other nodes or alongside the
// application, never overwrite one another: the job is stateless and resumes
// wherever it stopped. A value no key opens is counted and never rewritten.
// What is left under each key is recorded in encryption_key_usage; a key
// retires once nothing is left under it on either side.

import type { Prisma } from '@prisma/client'

import { inSchema } from '@/lib/config-backup/engine'
import { databaseSchema, prisma } from '@/lib/db/prisma'

import { decryptSecret, encryptSecret } from '../secret'
import { isSealedSecret, parseSealed, SEALED_VALUE_SOURCE } from './format'
import { EXTRA_SEALED_COLUMNS, scannedTables, type SealedColumn } from './registry'
import { activeKid, heldKids, keyringKey } from './state'

const SIDE = 'frontend'
export const LEGACY = 'legacy'
export const UNREADABLE = 'unreadable'

// A sealed value anywhere in a column's text form, for the SQL prefilter.
const PG_CANDIDATE = '[A-Za-z0-9+/]{16}\\.[A-Za-z0-9+/]{22}==\\.'
const TEXT_TYPES = new Set(['text', 'character varying', 'json', 'jsonb'])

interface Target extends SealedColumn {
  type: string
}

export interface MigrationResult {
  resealed: number
  remaining: Record<string, number>
}

const quote = (ident: string) => `"${ident.replace(/"/g, '""')}"`

class Tally {
  readonly counts = new Map<string, number>()
  add(key: string, n = 1) {
    this.counts.set(key, (this.counts.get(key) ?? 0) + n)
  }
}

type Tx = Prisma.TransactionClient

async function columnsOf(tx: Tx, tables: string[]): Promise<Map<string, { column: string; type: string }[]>> {
  const rows = await tx.$queryRaw<{ table_name: string; column_name: string; data_type: string }[]>`
    SELECT table_name, column_name, data_type FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ANY(${tables})`
  const out = new Map<string, { column: string; type: string }[]>()
  for (const r of rows) {
    if (!TEXT_TYPES.has(r.data_type)) continue
    const list = out.get(r.table_name) ?? []
    list.push({ column: r.column_name, type: r.data_type === 'character varying' ? 'text' : r.data_type })
    out.set(r.table_name, list)
  }
  return out
}

async function targets(tx: Tx): Promise<Target[]> {
  const scanned = scannedTables()
  const columns = await columnsOf(tx, [...scanned, ...EXTRA_SEALED_COLUMNS.map(c => c.table)])
  const out: Target[] = []
  for (const table of scanned) for (const c of columns.get(table) ?? []) out.push({ table, column: c.column, type: c.type })
  for (const extra of EXTRA_SEALED_COLUMNS) {
    const c = (columns.get(extra.table) ?? []).find(col => col.column === extra.column)
    if (c) out.push({ ...extra, type: c.type })
  }
  return out
}

/** Reseals what is not under the active key, within the budget; tallies the rest. */
function reseal(value: string, target: Target, active: string, budget: { left: number }, tally: Tally): { next: string; moved: string[] } {
  const moved: string[] = []
  const move = (sealed: string, from: string): string => {
    if (budget.left <= 0) {
      tally.add(from)
      return sealed
    }
    try {
      const next = encryptSecret(decryptSecret(sealed))
      budget.left--
      moved.push(from)
      return next
    } catch {
      tally.add(UNREADABLE)
      console.warn(`[keyring] a value of ${target.table}.${target.column} cannot be opened by any key: left as is`)
      return sealed
    }
  }

  if (target.sealPlaintext && value !== '' && !isSealedSecret(value)) {
    if (budget.left <= 0) {
      tally.add(LEGACY)
      return { next: value, moved }
    }
    budget.left--
    moved.push(LEGACY)
    return { next: encryptSecret(value), moved }
  }

  const next = value.replace(new RegExp(SEALED_VALUE_SOURCE, 'g'), match => {
    const sealed = parseSealed(match)
    if (sealed?.version === 'v2' && sealed.kid === active) return match
    if (sealed?.version === 'v2' && !keyringKey(sealed.kid)) {
      // No key of this install opens it, now or later.
      tally.add(UNREADABLE)
      return match
    }
    return move(match, sealed?.version === 'v2' ? sealed.kid : LEGACY)
  })
  return { next, moved }
}

/** One query per table: every row where one of its columns holds a candidate. */
async function migrateTable(tx: Tx, table: string, cols: Target[], active: string, budget: { left: number }, tally: Tally): Promise<number> {
  const qt = quote(table)
  // Only the parameters the query uses: Postgres refuses an unused one.
  const params: string[] = []
  const param = (value: string) => {
    if (!params.includes(value)) params.push(value)
    return '$' + String(params.indexOf(value) + 1)
  }
  const activePattern = 'v2:' + active + ':%'
  const where = cols.map(c => (c.sealPlaintext
    ? `(${quote(c.column)} IS NOT NULL AND ${quote(c.column)}::text NOT LIKE ${param(activePattern)})`
    : `${quote(c.column)}::text ~ ${param(PG_CANDIDATE)}`)).join(' OR ')
  const select = cols.map((c, i) => `${quote(c.column)}::text AS c${i}`).join(', ')
  const rows = await tx.$queryRawUnsafe<Record<string, string | null>[]>(
    `SELECT ctid::text AS id, ${select} FROM ${qt} WHERE ${where}`, ...params)

  let resealed = 0
  for (const row of rows) {
    for (const [i, target] of cols.entries()) {
      const value = row[`c${i}`]
      if (value === null || value === undefined) continue
      const { next, moved } = reseal(value, target, active, budget, tally)
      if (moved.length === 0) continue
      const column = quote(target.column)
      const updated = await tx.$executeRawUnsafe(
        `UPDATE ${qt} SET ${column} = $1::${target.type} WHERE ctid = $2::tid AND ${column}::text = $3`, next, row.id, value)
      if (updated === 1) resealed += moved.length
      else for (const from of moved) tally.add(from) // changed meanwhile: the next pass takes it
    }
  }
  return resealed
}

async function recordUsage(remaining: Record<string, number>): Promise<void> {
  const now = new Date()
  for (const [kid, count] of Object.entries(remaining)) {
    await prisma.encryptionKeyUsage.upsert({
      where: { side_kid: { side: SIDE, kid } },
      create: { side: SIDE, kid, remaining: count, checkedAt: now },
      update: { remaining: count, checkedAt: now },
    })
  }
}

/**
 * One pass: reseal up to `limit` values not under the active key, then record
 * what is left under each key (zero included, for every key this process
 * holds besides the active one, the legacy key and the unreadable values).
 */
export async function migrateOnce(limit = 200, schema = databaseSchema): Promise<MigrationResult> {
  const active = activeKid()
  if (!active) return { resealed: 0, remaining: {} }

  const budget = { left: limit }
  const tally = new Tally()
  // Raw queries run on the connection's search_path, not the adapter's
  // schema: pin it, one short transaction per table (lib/config-backup).
  const list = await inSchema(prisma, schema, tx => targets(tx))
  const byTable = new Map<string, Target[]>()
  for (const t of list) byTable.set(t.table, [...(byTable.get(t.table) ?? []), t])
  let resealed = 0
  for (const [table, cols] of byTable) resealed += await inSchema(prisma, schema, tx => migrateTable(tx, table, cols, active, budget, tally))

  const remaining: Record<string, number> = { [LEGACY]: 0, [UNREADABLE]: 0 }
  for (const kid of heldKids()) if (kid !== active) remaining[kid] = 0
  for (const [kid, count] of tally.counts) remaining[kid] = (remaining[kid] ?? 0) + count
  await recordUsage(remaining)
  return { resealed, remaining }
}
