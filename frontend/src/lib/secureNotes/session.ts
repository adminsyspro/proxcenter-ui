/**
 * Secure notes (issue #1596): the keys a user unlocked, kept in this tab's
 * memory only. Never in sessionStorage or on disk, and the AES key itself is
 * non-extractable. Unlocking once opens every note sealed with that key
 * until the tab idles for IDLE_MS, the user locks, or signs out (a full page
 * load, which empties this module anyway).
 */
import type { OpenKey, SecureKey } from "./crypto"

export const IDLE_MS = 15 * 60_000

const keys = new Map<string, OpenKey | SecureKey>()
const listeners = new Set<() => void>()
let idleTimer: ReturnType<typeof setTimeout> | null = null

function touch(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(forgetKeys, IDLE_MS)
}

export function rememberKey(k: OpenKey | SecureKey): void {
  keys.set(k.fingerprint, k)
  touch()
}

/** A key that opens the notes sealed under `fingerprint`. */
export function keyFor(fingerprint: string): OpenKey | null {
  const k = keys.get(fingerprint) ?? null
  if (k) touch()
  return k
}

/** The same, when it can also seal: an earlier key of the tenant (unwrapPreviousKeys) cannot. */
export function sealingKeyFor(fingerprint: string): SecureKey | null {
  const k = keys.get(fingerprint)
  if (!k || !("salt" in k)) return null
  touch()
  return k
}

export function forgetKeys(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  const had = keys.size > 0
  keys.clear()
  if (had) for (const l of listeners) l()
}

/** Called when the keys are dropped (idle, lock, sign-out). Returns the unsubscribe. */
export function onKeysForgotten(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
