// Loads the keyring of the frontend from encryption_keys (roadmap#311):
// every key that is not retired, unwrapped with the install's KEK. Runs at
// startup before anything decrypts, then every 30 s, which also tells the
// other processes which keys this one holds.
import { randomUUID } from 'node:crypto'
import os from 'node:os'

import { prisma } from '@/lib/db/prisma'

import { ensureKeys, promotePending } from './bootstrap'
import { resolveKekProviders } from './kek'
import { loadStoredKek, settleKekChange } from './kekSettingsStore'
import { retireIfUnused, rewrapIfReady } from './rotate'
import { activeKid, heldKids, heldPepper, keyringKey, openedFrom, requestRefresh, setKeyring, setKeyringUnavailable, setRefresher } from './state'

export { activeKid, keyringKey, pepper, requestRefresh } from './state'

const HEARTBEAT_MS = 30_000
/** A holder row not refreshed for this long belongs to a process that is gone. */
const HOLDER_FORGET_MS = 24 * 60 * 60 * 1000
const BOOT_ID = randomUUID()

export function keyringProcessId(): string {
  return `frontend:${os.hostname()}:${BOOT_ID}`
}

export async function loadKeyring(): Promise<void> {
  setRefresher(loadKeyring)
  try {
    await loadKeys()
    setKeyringUnavailable(undefined)
  } catch (err) {
    setKeyringUnavailable((err as Error).message)
    throw err
  }
}

async function loadKeys(): Promise<void> {
  // The key-encrypting key set from the settings card, if any: another
  // process may have changed it since the last beat.
  await loadStoredKek()
  const { all } = resolveKekProviders()
  const byRef = new Map(all.map(p => [p.ref, p]))
  // Retired data keys too, read-only: a process that had not refreshed may
  // still have sealed a value under one (roadmap#311).
  const rows = await prisma.encryptionKey.findMany()
  const keys = new Map<string, Buffer>()
  const opened = new Map<string, string>()
  let active: string | undefined
  let pepperValue: string | undefined
  const missing: string[] = []
  for (const row of rows) {
    if (row.purpose !== 'dek' && row.purpose !== 'pepper') continue // recovery escrow
    // A key held from the same stored wrapping needs no KEK call: the KMS is
    // asked only for new or rewrapped keys. A key this process already holds
    // stays usable when its key-encrypting key stops answering (KMS outage):
    // only a process that never held it cannot read the secrets.
    const from = `${row.kekRef}\u0000${row.wrapped}`
    const heldClear = row.purpose === 'pepper' ? held(heldPepper()) : keyringKey(row.kid)
    let clear = openedFrom(row.kid) === from ? heldClear : undefined
    if (!clear) {
      clear = await openKey(row, byRef.get(row.kekRef), row.state !== 'retired')
      if (clear) opened.set(row.kid, from)
      else clear = heldClear
    } else opened.set(row.kid, from)
    if (!clear) {
      if (row.state === 'active') missing.push(row.kid)
      continue
    }
    if (row.purpose === 'pepper') pepperValue = clear.toString('utf8')
    else {
      keys.set(row.kid, clear)
      if (row.state === 'active') active = row.kid
    }
  }
  // The active data key or the pepper cannot be held (KMS unreachable, wrong
  // key file, key-encrypting key not configured): the secrets are unreadable.
  if (missing.length > 0) throw new Error(`the active encryption keys cannot be unwrapped with the configured key-encrypting key: ${missing.join(', ')}`)
  setKeyring(keys, active, pepperValue, opened)
}

type KeyRow = { kid: string; wrapped: string; kekRef: string }
// A retired key no configured KEK opens (retired before a KEK was lost) is not
// reported: nothing is sealed under it any more.
type Provider = ReturnType<typeof resolveKekProviders>['all'][number]

async function openKey(row: KeyRow, provider: Provider | undefined, report: boolean): Promise<Buffer | undefined> {
  if (!provider) {
    if (report) console.warn(`[keyring] key ${row.kid} is wrapped by ${row.kekRef}, which this process is not configured for`)
    return undefined
  }
  try {
    return await provider.unwrap(row.wrapped)
  } catch {
    if (report) console.error(`[keyring] key ${row.kid} cannot be unwrapped by ${provider.ref}`)
    return undefined
  }
}

function held(value: string | undefined): Buffer | undefined {
  return value === undefined ? undefined : Buffer.from(value, 'utf8')
}

export async function writeHeartbeat(): Promise<void> {
  const now = new Date()
  const kekRefs = resolveKekProviders().all.map(p => p.ref)
  const data = { role: 'frontend', node: os.hostname(), kids: heldKids(), kekRefs, writesV2: activeKid() !== undefined, seenAt: now }
  await prisma.encryptionKeyHolder.upsert({ where: { processId: keyringProcessId() }, create: { processId: keyringProcessId(), ...data }, update: data })
  await prisma.encryptionKeyHolder.deleteMany({ where: { seenAt: { lt: new Date(now.getTime() - HOLDER_FORGET_MS) } } })
}

/**
 * One beat: reload the keys, say which ones this process holds, create the
 * keys a new install lacks, use a waiting data key once every live process
 * holds it, move the keys to a new key-encrypting key once every live
 * process can use it (then forget the one a change from the settings card
 * left), and retire the data keys nothing is left under.
 */
export async function keyringTick(): Promise<void> {
  await requestRefresh()
  await writeHeartbeat()
  await ensureKeys()
  const promoted = await promotePending()
  const rewrapped = await rewrapIfReady()
  const settled = await settleKekChange()
  await retireIfUnused()
  if (promoted || rewrapped > 0 || settled) await requestRefresh()
}

export function startKeyringHeartbeat(): void {
  const beat = async () => {
    try {
      await keyringTick()
    } catch (err) {
      console.error('[keyring] refresh failed:', (err as Error).message)
    }
  }
  void beat()
  setInterval(() => void beat(), HEARTBEAT_MS).unref()
}
