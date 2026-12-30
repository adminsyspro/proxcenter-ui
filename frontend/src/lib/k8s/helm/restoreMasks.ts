import { MASK_RE, type Path } from './overrides'
import { redactValues } from './redact'

// Server only (redact.ts holds the masking key). The masks a release shows in
// place of secrets put back to the real values, but only where the release
// itself masks a value: a mask moved elsewhere would hand the secret to a
// place that shows it in clear.

type Values = Record<string, unknown>

function isPlainObject(v: unknown): v is Values {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** An own property, set as data even when the key is __proto__. */
function setOwn(obj: Values, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })
}

function ownValue(obj: unknown, key: string | number): unknown {
  if (Array.isArray(obj)) return typeof key === 'number' ? obj[key] : undefined
  return isPlainObject(obj) && typeof key === 'string' && Object.hasOwn(obj, key) ? obj[key] : undefined
}

/** a.b[2].c; a key holding a dot, a bracket or a quote, or empty, reads ["k"]. */
export function formatPath(path: Path): string {
  let out = ''
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`
    else if (seg === '' || /[.[\]"]/.test(seg)) out += `[${JSON.stringify(seg)}]`
    else out += out ? `.${seg}` : seg
  }
  return out
}

function containsMask(v: unknown): boolean {
  if (typeof v === 'string') return MASK_RE.test(v)
  if (Array.isArray(v)) return v.some(containsMask)
  return isPlainObject(v) && Object.values(v).some(containsMask)
}

class MaskMisplaced {
  constructor(readonly path: Path) {}
}

/** `value` with each mask replaced by the real value at its path; real and redacted walk alongside. */
function restoreAt(value: unknown, real: unknown, redacted: unknown, path: Path): unknown {
  if (typeof value === 'string' && MASK_RE.test(value)) {
    if (typeof redacted !== 'string' || !MASK_RE.test(redacted)) throw new MaskMisplaced(path)
    return real
  }
  if (Array.isArray(value)) {
    if (!containsMask(value)) return value
    if (!Array.isArray(real) || real.length !== value.length) throw new MaskMisplaced(path)
    return value.map((v, i) => restoreAt(v, real[i], ownValue(redacted, i), [...path, i]))
  }
  if (isPlainObject(value)) {
    const out: Values = {}
    for (const k of Object.keys(value)) setOwn(out, k, restoreAt(value[k], ownValue(real, k), ownValue(redacted, k), [...path, k]))
    return out
  }
  return value
}

/** Each mask replaced by the real value at the same path, if the release masks a value there. */
export function restoreMasks(delta: Record<string, unknown>, real: Record<string, unknown>): { ok: true; values: Record<string, unknown> } | { ok: false; error: 'mask_misplaced'; path: string } {
  try {
    return { ok: true, values: restoreAt(delta, real, redactValues(real), []) as Values }
  } catch (e) {
    if (e instanceof MaskMisplaced) return { ok: false, error: 'mask_misplaced', path: formatPath(e.path) }
    throw e
  }
}
