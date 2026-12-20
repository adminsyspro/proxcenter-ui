// Loads the keyring of the frontend from encryption_keys (roadmap#311):
// every key that is not retired, unwrapped with the install's KEK. Runs at
// startup before anything decrypts, then every 30 s, which also tells the
// other processes which keys this one holds.
import { randomUUID } from 'node:crypto'
import os from 'node:os'

import { prisma } from '@/lib/db/prisma'

import { ensureKeys, promotePending } from './bootstrap'
import { resolveKekProviders } from './kek'
import { retireIfUnused, rewrapIfReady } from './rotate'
import { activeKid, heldKids, requestRefresh, setKeyring, setKeyringUnavailable, setRefresher } from './state'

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
  const { all } = resolveKekProviders()
  const byRef = new Map(all.map(p => [p.ref, p]))
  const rows = await prisma.encryptionKey.findMany({ where: { state: { not: 'retired' } } })
  const keys = new Map<string, Buffer>()
  let active: string | undefined
  let pepperValue: string | undefined
  let attempted = 0
  let opened = 0
  for (const row of rows) {
    if (row.purpose !== 'dek' && row.purpose !== 'pepper') continue // recovery escrow
    const provider = byRef.get(row.kekRef)
    if (!provider) {
      console.warn(`[keyring] key ${row.kid} is wrapped by ${row.kekRef}, which this process is not configured for: skipped`)
      continue
    }
    let clear: Buffer
    attempted++
    try {
      clear = await provider.unwrap(row.wrapped)
      opened++
    } catch {
      console.error(`[keyring] key ${row.kid} cannot be unwrapped by ${provider.ref}: skipped`)
      continue
    }
    if (row.purpose === 'pepper') pepperValue = clear.toString('utf8')
    else if (row.purpose === 'dek') {
      keys.set(row.kid, clear)
      if (row.state === 'active') active = row.kid
    }
  }
  // Keys are stored for this process's key-encrypting keys but none opened
  // (KMS unreachable, wrong key file): the application cannot read its secrets.
  if (attempted > 0 && opened === 0) throw new Error('no stored key could be unwrapped with the configured key-encrypting key')
  setKeyring(keys, active, pepperValue)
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
 * process can use it, and retire the data keys nothing is left under.
 */
export async function keyringTick(): Promise<void> {
  await requestRefresh()
  await writeHeartbeat()
  await ensureKeys()
  const promoted = await promotePending()
  const rewrapped = await rewrapIfReady()
  await retireIfUnused()
  if (promoted || rewrapped > 0) await requestRefresh()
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
  setInterval(beat, HEARTBEAT_MS).unref()
}
