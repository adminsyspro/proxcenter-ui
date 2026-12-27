/**
 * Token buckets for the broker (roadmap#285). In memory and per process: with
 * several ProxCenter replicas (HA) each one holds its own buckets, so the
 * effective ceiling is the rule times the number of replicas.
 */
export type RateRule = { capacity: number; refillPerS: number }

type Bucket = { tokens: number; at: number; fullAfterMs: number }

const buckets = new Map<string, Bucket>()
const SWEEP_EVERY = 1000
const KEPT_MS = 5 * 60_000
let calls = 0

/** A bucket idle long enough to be full again carries no information. */
function sweep(now: number): void {
  for (const [key, b] of buckets) {
    if (now - b.at > Math.max(KEPT_MS, b.fullAfterMs)) buckets.delete(key)
  }
}

export function takeToken(key: string, rule: RateRule): { ok: true } | { ok: false; retryAfterS: number } {
  const now = Date.now()
  if (++calls % SWEEP_EVERY === 0) sweep(now)
  const b = buckets.get(key) ?? { tokens: rule.capacity, at: now, fullAfterMs: (rule.capacity / rule.refillPerS) * 1000 }
  b.tokens = Math.min(rule.capacity, b.tokens + ((now - b.at) / 1000) * rule.refillPerS)
  b.at = now
  buckets.set(key, b)
  if (b.tokens >= 1) {
    b.tokens -= 1
    return { ok: true }
  }
  return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - b.tokens) / rule.refillPerS)) }
}

/** Give back the token a request took but did not use (a connect the portal has to repeat). */
export function refundToken(key: string, rule: RateRule): void {
  const b = buckets.get(key)
  if (b) b.tokens = Math.min(rule.capacity, b.tokens + 1)
}

export function _resetRateLimits(): void {
  buckets.clear()
  calls = 0
}

/** Test hook: buckets held right now, after dropping the idle ones. */
export function _rateLimitSize(): number {
  sweep(Date.now())
  return buckets.size
}
