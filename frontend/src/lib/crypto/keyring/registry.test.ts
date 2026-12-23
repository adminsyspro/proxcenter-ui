// CI guard (roadmap#311): a sealed column the migration does not know would
// keep its values under an old key forever, and that key could never retire.
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { EXTRA_SEALED_COLUMNS, scannedTables } from './registry'

const schema = readFileSync(path.join(__dirname, '..', '..', '..', '..', 'prisma', 'schema.prisma'), 'utf8')

/** Every String field that holds a sealed value by its name, as table.column. */
function sealedFields(): string[] {
  const out: string[] = []
  for (const m of schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)) {
    const [, model, body] = m
    const table = /@@map\("([^"]+)"\)/.exec(body)?.[1] ?? model
    for (const f of body.matchAll(/^\s+(\w+)\s+String\??([^\n]*)$/gm)) {
      const [, field, rest] = f
      if (!/(Enc|Encrypted)$/.test(field) && field !== 'pbsTokenSecret' && field !== 'idToken') continue
      out.push(`${table}.${/@map\("([^"]+)"\)/.exec(rest)?.[1] ?? field}`)
    }
  }
  return out
}

describe('sealed column registry', () => {
  it('finds the sealed fields of the schema (the guard itself works)', () => {
    expect(sealedFields()).toEqual(expect.arrayContaining(['Connection.apiTokenEnc', 'sessions.id_token', 'backup_targets.secret_key_enc']))
  })

  it('covers every sealed field: in a backup table, or listed', () => {
    const scanned = new Set(scannedTables())
    const listed = new Set(EXTRA_SEALED_COLUMNS.map(c => `${c.table}.${c.column}`))
    const missing = sealedFields().filter(f => !scanned.has(f.split('.')[0]) && !listed.has(f))
    expect(missing).toEqual([])
  })

  it('lists no column twice nor one a backup table already covers', () => {
    const scanned = new Set(scannedTables())
    const listed = EXTRA_SEALED_COLUMNS.map(c => `${c.table}.${c.column}`)
    expect(new Set(listed).size).toBe(listed.length)
    expect(EXTRA_SEALED_COLUMNS.filter(c => scanned.has(c.table))).toEqual([])
  })
})
