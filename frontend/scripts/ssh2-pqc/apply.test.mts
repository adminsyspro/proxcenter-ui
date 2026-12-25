import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { applyEdits, patchSsh2 } from './apply.mts'
import { EDITS, KEX_NAME, MARKER } from './edits.mts'

const require = createRequire(import.meta.url)
const installed = dirname(require.resolve('ssh2/package.json'))
const FILES = Object.keys(EDITS)

/** The installed file as npm ships it: every insert taken out if it was patched. */
function pristine(file: string) {
  let text = readFileSync(join(installed, file), 'utf8')
  for (const { insert } of EDITS[file]) text = text.replace(insert, '')
  return text
}

let dir = ''
const read = (file: string) => readFileSync(join(dir, file), 'utf8')

beforeEach(() => {
  // Under node_modules, so the copy still resolves ssh2's own dependencies (asn1).
  const cache = join(installed, '..', '.cache')
  mkdirSync(cache, { recursive: true })
  dir = mkdtempSync(join(cache, 'ssh2-pqc-'))
  cpSync(join(installed, 'lib'), join(dir, 'lib'), { recursive: true })
  for (const file of FILES) writeFileSync(join(dir, file), pristine(file))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('patchSsh2', () => {
  it('adds the exchange to ssh2 as npm ships it, then knows it did', () => {
    expect(patchSsh2(dir)).toBe('applied')
    for (const file of FILES) {
      expect(read(file)).toContain(MARKER)
      for (const { anchor, insert } of EDITS[file]) expect(read(file)).toContain(insert + anchor)
    }
    expect(patchSsh2(dir)).toBe('already')
  })

  it('makes the patched ssh2 offer the hybrid first', () => {
    patchSsh2(dir)
    const constants = createRequire(join(dir, 'package.json'))('./lib/protocol/constants.js')
    expect(constants.mlkemSupported).toBe(true)
    expect(constants.DEFAULT_KEX[0]).toBe(KEX_NAME)
    expect(constants.SUPPORTED_KEX).toContain(KEX_NAME)
  })

  it('does nothing when ssh2 has the exchange itself', () => {
    const kex = join(dir, 'lib/protocol/kex.js')
    writeFileSync(kex, `${read('lib/protocol/kex.js')}\n// case '${KEX_NAME}':\n`)
    expect(patchSsh2(dir)).toBe('native')
    expect(read('lib/protocol/constants.js')).not.toContain(MARKER)
  })

  it('writes nothing when an anchor moved in one of the files', () => {
    const constantsBefore = read('lib/protocol/constants.js')
    writeFileSync(join(dir, 'lib/protocol/kex.js'), read('lib/protocol/kex.js').replace('  return (negotiated, ...args) => {', '  return (n) => {'))
    expect(() => patchSsh2(dir)).toThrow(/lib\/protocol\/kex\.js: expected the anchor .* once, found it 0 times/)
    expect(read('lib/protocol/constants.js')).toBe(constantsBefore)
  })

  it('refuses a half-patched package', () => {
    const file = 'lib/protocol/constants.js'
    writeFileSync(join(dir, file), applyEdits(file, read(file), EDITS[file]))
    expect(() => patchSsh2(dir)).toThrow(/partly patched/)
  })
})

describe('applyEdits', () => {
  it('refuses an anchor found twice', () => {
    expect(() => applyEdits('f.js', 'AA', [{ anchor: 'A', insert: 'x' }])).toThrow(/found it 2 times/)
  })

  it('inserts the text verbatim, $ patterns included', () => {
    expect(applyEdits('f.js', 'a B c', [{ anchor: 'B', insert: '$&$1' }])).toBe('a $&$1B c')
  })
})
