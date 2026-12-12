// Kubernetes resource quantities ("500m", "1Gi", "1.5k", "1e3") as plain numbers.
// Pure: shared by the server projections and the views.

const SUFFIX: Record<string, number> = {
  '': 1,
  m: 1e-3,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
}

const QUANTITY_RE = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)([a-zA-Z]{0,2})$/

/** The value of a quantity, or NaN when it is not one. */
export function parseQuantity(raw: string): number {
  const m = QUANTITY_RE.exec(String(raw ?? '').trim())
  if (!m) return Number.NaN
  const factor = SUFFIX[m[2]]
  if (factor === undefined) return Number.NaN
  return Number(m[1]) * factor
}

/** How much of a quota is used, from 0 to 1 (or more); null when it cannot be told. */
export function quotaRatio(used: string, hard: string): number | null {
  const u = parseQuantity(used)
  const h = parseQuantity(hard)
  if (Number.isNaN(u) || Number.isNaN(h)) return null
  if (h === 0) return u > 0 ? 1 : null
  return u / h
}
