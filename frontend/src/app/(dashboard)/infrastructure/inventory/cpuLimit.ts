/**
 * PVE returns `cpulimit` as a string ("0", "2"), unlike cores or sockets.
 * Undefined when the guest has no limit set or the value is unreadable.
 */
export function parseCpuLimit(raw: unknown): number | undefined {
  const limit = typeof raw === 'number' ? raw : Number.parseFloat(String(raw ?? ''))

  return Number.isFinite(limit) ? limit : undefined
}

/**
 * The `cpulimit` part of a config write: empty when nothing changes, so saving
 * the cores of a guest without a limit does not add `cpulimit: 0` to it.
 */
export function cpuLimitPatch(enabled: boolean, limit: number, current: number | undefined): { cpulimit?: number } {
  const next = enabled && limit > 0 ? limit : 0

  return next === (current ?? 0) ? {} : { cpulimit: next }
}
