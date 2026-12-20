// In-memory keyring of this process (roadmap#311). No database import here:
// decryptSecret reads it synchronously, and keyring.ts fills it.

interface KeyringState {
  keys: Map<string, Buffer>
  active?: string
  pepper?: string
  refresh?: () => Promise<void>
  pending?: Promise<void>
  /** Why the keys could not be loaded; set only while they cannot. */
  unavailable?: string
}

declare global {
  // eslint-disable-next-line no-var
  var __pxcKeyring: KeyringState | undefined
}

function state(): KeyringState {
  globalThis.__pxcKeyring ??= { keys: new Map() }
  return globalThis.__pxcKeyring
}

export function setKeyring(keys: Map<string, Buffer>, active: string | undefined, pepper: string | undefined): void {
  const s = state()
  s.keys = keys
  s.active = active
  s.pepper = pepper
}

export function keyringKey(kid: string): Buffer | undefined {
  return state().keys.get(kid)
}

export function heldKids(): string[] {
  return [...state().keys.keys()].sort()
}

export function activeKid(): string | undefined {
  return state().active
}

/** The pepper of the token hashes: the stored one, else APP_SECRET as before. */
export function pepper(): string {
  return state().pepper ?? process.env.APP_SECRET ?? ''
}

export function setRefresher(fn: () => Promise<void>): void {
  state().refresh = fn
}

/** Reloads the keyring once, however many callers ask at the same time. */
export function requestRefresh(): Promise<void> {
  const s = state()
  if (!s.refresh) return Promise.resolve()
  s.pending ??= s.refresh().finally(() => { s.pending = undefined })
  return s.pending
}

/** Records why the keys cannot be loaded, or clears it (undefined). */
export function setKeyringUnavailable(reason: string | undefined): void {
  state().unavailable = reason
}

/** True while the keys cannot be loaded (KEK missing or unreachable). */
export function keyringUnavailable(): boolean {
  return state().unavailable !== undefined
}
