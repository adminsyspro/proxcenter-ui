/**
 * The console windows of a tab, kept across a reload in sessionStorage: a new
 * tab starts with none. Only what names a guest and places its window is
 * kept, never a ticket, a password or a socket address (the console page asks
 * for a fresh ticket when it loads). Bound to the signed-in user, and cleared
 * at sign-out.
 */
import type { ConsoleWindowsState, PersistedWin } from './windows'

export const CONSOLE_WINDOWS_STORAGE_KEY = 'proxcenter.consoleWindows.v1'
const VERSION = 1

const isText = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function persisted(v: unknown): PersistedWin | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>

  if (!isText(o.connId) || !isText(o.node) || !isText(o.vmid)) return null
  if (o.type !== 'qemu' && o.type !== 'lxc' && o.type !== 'kubectl') return null
  if (o.protocol !== 'novnc' && o.protocol !== 'spice') return null
  if (![o.x, o.y, o.w, o.h, o.z].every(isNumber)) return null
  if (typeof o.minimized !== 'boolean' || typeof o.maximized !== 'boolean') return null

  return {
    connId: o.connId, type: o.type, node: o.node, vmid: o.vmid, protocol: o.protocol,
    ...(isText(o.name) ? { name: o.name } : {}),
    ...(o.type === 'kubectl' && isText(o.namespace) ? { namespace: o.namespace } : {}),
    x: o.x as number, y: o.y as number, w: o.w as number, h: o.h as number, z: o.z as number,
    minimized: o.minimized, maximized: o.maximized,
  }
}

export function saveConsoleWindows(storage: Storage, user: string, s: ConsoleWindowsState): void {
  try {
    if (s.windows.length === 0) {
      storage.removeItem(CONSOLE_WINDOWS_STORAGE_KEY)

      return
    }

    const windows = s.windows.map(w => persisted(w)).filter((w): w is PersistedWin => w !== null)

    storage.setItem(CONSOLE_WINDOWS_STORAGE_KEY, JSON.stringify({ v: VERSION, user, windows }))
  } catch {
    // Storage full or disabled: the windows only live until the reload.
  }
}

export function loadConsoleWindows(storage: Storage, user: string): PersistedWin[] {
  try {
    const raw = storage.getItem(CONSOLE_WINDOWS_STORAGE_KEY)

    if (!raw) return []
    const data = JSON.parse(raw)

    if (data?.v !== VERSION || data.user !== user || !Array.isArray(data.windows)) return []

    return data.windows.map(persisted).filter((w: PersistedWin | null): w is PersistedWin => w !== null)
  } catch {
    return []
  }
}

export function clearConsoleWindows(storage?: Storage): void {
  try {
    const target = storage ?? (typeof window === 'undefined' ? undefined : window.sessionStorage)

    target?.removeItem(CONSOLE_WINDOWS_STORAGE_KEY)
  } catch {
    // No storage to clear.
  }
}
