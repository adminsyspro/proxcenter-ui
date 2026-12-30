// Issue #1596: the secure notes of a guest must open without ProxCenter, from
// a backup's config and the passphrase alone. The blocks here are sealed by
// the browser code itself, so the script and the app cannot drift apart.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

import { joinSecureBlock, recoveryKit } from '../src/lib/secureNotes/block.ts'
import { changePassphrase, deriveSecureKey, sealSecureNote } from '../src/lib/secureNotes/crypto.ts'
import type { RecoveryKit } from '../src/lib/secureNotes/block.ts'
import { recoverSecureNote } from './secure-notes-recover.mjs'

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'secure-notes-recover.mjs')
const PASS = 'legal hold team 2026'
const SALT = 'c2FsdHNhbHRzYWx0c2FsdA'
const TEXT = '# Case 2026-118\n\n| Account | Password |\n|---|---|\n| légal | s3cr3t:%x |'

const NEW_PASS = 'rotated passphrase 2027'

let description: string
/** The kit downloaded after PASS was changed to NEW_PASS: the earlier key, wrapped. */
let kit: RecoveryKit

/** What PVE writes in /etc/pve/qemu-server/<vmid>.conf (PVE::ParseUtils::encode_text). */
function asPveConf(descr: string) {
  const encode = (line: string) => Array.from(new TextEncoder().encode(line), b =>
    (b >= 0x20 && b <= 0x7e && b !== 0x25 && b !== 0x3a) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('')
  return descr.split('\n').map(l => `#${encode(l)}`).join('\n') + '\nboot: order=scsi0\ncores: 2\nmemory: 2048\nscsi0: local-lvm:vm-100-disk-0,size=32G\n'
}

beforeAll(async () => {
  const key = await deriveSecureKey(PASS, SALT, 100_000)
  description = joinSecureBlock('Public notes', await sealSecureNote(TEXT, key))
  const change = await changePassphrase(key, [], PASS, NEW_PASS, 100_000)
  kit = recoveryKit({ salt: change.key.salt, iterations: change.key.iterations, previousKeys: change.previousKeys })
})

describe('recoverSecureNote', () => {
  it('opens the block of a description copied from Proxmox', async () => {
    expect(await recoverSecureNote(description, PASS)).toBe(TEXT)
  })

  it('opens the block of a guest config file from a backup', async () => {
    expect(await recoverSecureNote(asPveConf(description), PASS)).toBe(TEXT)
  })

  it('says so on a wrong passphrase', async () => {
    await expect(recoverSecureNote(description, 'not the passphrase')).rejects.toThrow('wrong passphrase')
  })

  it('says so when there is no block', async () => {
    await expect(recoverSecureNote('Public notes only', PASS)).rejects.toThrow('no secure notes block')
  })
})

describe('recoverSecureNote with a recovery kit', () => {
  it('opens a note written under an earlier passphrase with the current one', async () => {
    expect(await recoverSecureNote(description, NEW_PASS, kit)).toBe(TEXT)
  })

  it('still opens it with the passphrase it was written with', async () => {
    expect(await recoverSecureNote(description, PASS, kit)).toBe(TEXT)
  })

  it('does not open it with the current passphrase alone', async () => {
    await expect(recoverSecureNote(description, NEW_PASS)).rejects.toThrow('wrong passphrase')
  })

  it('says so on a wrong passphrase', async () => {
    await expect(recoverSecureNote(description, 'not the passphrase', kit)).rejects.toThrow('wrong passphrase')
  })

  it('says so when the kit holds no key for the note', async () => {
    await expect(recoverSecureNote(description, NEW_PASS, { ...kit, previousKeys: [] }))
      .rejects.toThrow('the recovery kit holds no key for this note')
  })

  it('refuses a file that is not a recovery kit', async () => {
    await expect(recoverSecureNote(description, NEW_PASS, { salt: 'x' })).rejects.toThrow('not a recovery kit')
  })
})

describe('secure-notes-recover.mjs command line', () => {
  it('takes the recovery kit with --kit', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pxc-recover-'))
    const conf = path.join(dir, '100.conf')
    const kitFile = path.join(dir, 'kit.json')
    writeFileSync(conf, asPveConf(description))
    writeFileSync(kitFile, JSON.stringify(kit))
    const run = spawnSync(process.execPath, [SCRIPT, conf, '--kit', kitFile], { input: `${NEW_PASS}\n`, encoding: 'utf8' })
    expect(run.stderr).toBe('')
    expect(run.status).toBe(0)
    expect(run.stdout).toBe(`${TEXT}\n`)
  })

  it('prints the secure notes of a config file, the passphrase read from stdin', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pxc-recover-'))
    const conf = path.join(dir, '100.conf')
    writeFileSync(conf, asPveConf(description))
    const run = spawnSync(process.execPath, [SCRIPT, conf], { input: `${PASS}\n`, encoding: 'utf8' })
    expect(run.status).toBe(0)
    expect(run.stdout).toBe(`${TEXT}\n`)
  })

  it('exits 1 with a message on a wrong passphrase', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pxc-recover-'))
    const conf = path.join(dir, '100.conf')
    writeFileSync(conf, asPveConf(description))
    const run = spawnSync(process.execPath, [SCRIPT, conf], { input: 'wrong\n', encoding: 'utf8' })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('wrong passphrase')
    expect(run.stdout).toBe('')
  })
})
