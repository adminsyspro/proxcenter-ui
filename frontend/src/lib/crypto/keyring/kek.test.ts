import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { openPayload } from './aead'
import { resolveKekProvider, resolveKekProviders } from './kek'
import vectors from './testdata/kek-vectors.json'

function kekFile(content: string | Buffer): string {
  const p = path.join(mkdtempSync(path.join(tmpdir(), 'kek-')), 'kek')
  writeFileSync(p, content, { mode: 0o600 })
  return p
}

describe('appsecret KEK provider', () => {
  const env = { APP_SECRET: vectors.appSecret }

  it('is the default and derives the KEK of the vectors', async () => {
    const p = resolveKekProvider(env)
    expect(p.ref).toBe(vectors.appsecretKekRef)
    expect((await p.unwrap(vectors.wrappedDek)).toString('hex')).toBe(vectors.dekHex)
  })

  it('never uses sha256(APP_SECRET), the legacy data key, as KEK', async () => {
    const p = resolveKekProvider(env)
    await expect(p.unwrap(vectors.legacyCiphertext)).rejects.toThrow()
  })

  it('wraps what it unwraps', async () => {
    const p = resolveKekProvider(env)
    const dek = Buffer.alloc(32, 9)
    expect(await p.unwrap(await p.wrap(dek))).toEqual(dek)
  })

  it('needs APP_SECRET', () => {
    expect(() => resolveKekProvider({})).toThrow('APP_SECRET is missing')
  })
})

describe('file KEK provider', () => {
  it('reads 64 hex chars and names the key by its fingerprint', async () => {
    const p = resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'file', PROXCENTER_KEK_FILE: kekFile(`${vectors.fileKekHex}\n`) })
    expect(p.ref).toBe(vectors.fileKekRef)
    const dek = Buffer.alloc(32, 5)
    expect(await p.unwrap(await p.wrap(dek))).toEqual(dek)
  })

  it('reads 32 raw bytes', () => {
    const raw = Buffer.from(vectors.fileKekHex, 'hex')
    expect(resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'file', PROXCENTER_KEK_FILE: kekFile(raw) }).ref).toBe(vectors.fileKekRef)
  })

  it.each([['too short', 'abcd'], ['not hex', 'z'.repeat(64)], ['empty', '']])('refuses a key file that is %s', (_, content) => {
    expect(() => resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'file', PROXCENTER_KEK_FILE: kekFile(content) })).toThrow('invalid KEK file')
  })

  it('refuses a missing path', () => {
    expect(() => resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'file' })).toThrow('PROXCENTER_KEK_FILE')
  })
})

// roadmap#311 review M1: a running process keeps the key-encrypting key it
// resolved while its settings stay the same; deleting the key file after the
// start (a tmpfs file a script drops) must not make the keys unavailable.
describe('resolveKekProviders', () => {
  it('resolves once while the settings stay the same, again when they change', () => {
    const file = kekFile(vectors.fileKekHex)
    const env = { PROXCENTER_KEK_PROVIDER: 'file', PROXCENTER_KEK_FILE: file, APP_SECRET: vectors.appSecret }
    const first = resolveKekProviders(env)
    rmSync(file)
    expect(resolveKekProviders({ ...env })).toBe(first)
    expect(() => resolveKekProviders({ ...env, PROXCENTER_KEK_FILE: `${file}-other` })).toThrow()
  })
})

it('refuses an unknown provider', () => {
  expect(() => resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'hsm' })).toThrow('unknown KEK provider hsm')
})

it('opens the vector ciphertexts with the vector keys', () => {
  const dek = Buffer.from(vectors.dekHex, 'hex')
  expect(openPayload(dek, vectors.v2Ciphertext.split(':')[2]).toString('utf8')).toBe(vectors.plaintext)
})
