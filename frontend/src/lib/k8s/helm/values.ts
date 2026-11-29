// The values a release runs with, merged as Helm merges them (CoalesceValues):
// the user-supplied values win, maps merge key by key, a null removes the
// chart's default. Only the top-level chart: a release record does not keep
// its subcharts, so `helm get values --all` does the same.

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** One key: the user's value, merged into the default when both are maps; undefined drops the key. */
function coalesceKey(defaultValue: unknown, userValue: unknown, userHasKey: boolean): unknown {
  if (!userHasKey) return defaultValue === null ? undefined : defaultValue
  if (userValue === null) return undefined
  return isPlainObject(userValue) && isPlainObject(defaultValue) ? coalesceValues(defaultValue, userValue) : userValue
}

export function coalesceValues(defaults: unknown, supplied: unknown): Record<string, unknown> {
  const base = isPlainObject(defaults) ? defaults : {}
  const user = isPlainObject(supplied) ? supplied : {}
  const out: Record<string, unknown> = {}
  for (const k of new Set([...Object.keys(base), ...Object.keys(user)])) {
    const v = coalesceKey(base[k], user[k], k in user)
    if (v !== undefined) out[k] = v
  }
  return out
}
