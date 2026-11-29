import { createHmac, randomBytes } from 'node:crypto'
import { parseAllDocuments, isMap, isPair, isScalar, isSeq, visit, type Document } from 'yaml'

// What a release shows to whoever may view the cluster, with what could be a
// secret masked: the explorer never serves a Secret, ConfigMap data or an
// environment value, and a release's values and manifest carry all three.
// A masked value reads [redacted:<8 hex>], an HMAC under a key drawn when the
// process starts: the same value masks the same way within the process, so a
// diff between two revisions shows that a secret changed without showing it,
// and nothing outside the process can test a guess against the mask.

const MASK_KEY = randomBytes(32)
const MIN_REPLACED_LENGTH = 4

export function maskValue(value: unknown): string {
  return `[redacted:${createHmac('sha256', MASK_KEY).update(String(value)).digest('hex').slice(0, 8)}]`
}

const SENSITIVE_PARTS = ['password', 'passwd', 'secret', 'token', 'apikey', 'accesskey', 'privatekey', 'credential', 'auth', 'salt', 'dsn', 'connectionstring']
const SENSITIVE_ENDINGS = ['key', 'cert', 'certificate', 'crt', 'pem', 'jwt']

/** A values key that looks like it holds a secret. */
export function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replaceAll(/[-_.]/g, '')
  return SENSITIVE_PARTS.some(p => k.includes(p)) || SENSITIVE_ENDINGS.some(e => k.endsWith(e))
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Strings and numbers under a sensitive key (at any depth) masked; `found` collects them. */
export function redactValues(values: unknown, found: Set<string> = new Set(), sensitive = false): unknown {
  if (Array.isArray(values)) return values.map(v => redactValues(v, found, sensitive))
  if (isPlainObject(values)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(values)) out[k] = redactValues(v, found, sensitive || isSensitiveKey(k))
    return out
  }
  if (sensitive && (typeof values === 'string' || typeof values === 'number') && String(values) !== '') {
    found.add(String(values))
    return maskValue(values)
  }
  return values
}

/** Every occurrence of the given secrets in a text masked, longest first. */
export function maskOccurrences(text: string, secrets: Iterable<string>): string {
  const list = [...secrets].filter(s => s.length >= MIN_REPLACED_LENGTH).sort((a, b) => b.length - a.length)
  let out = text
  for (const s of list) out = out.split(s).join(maskValue(s))
  return out
}

function maskScalar(node: unknown): void {
  if (isScalar(node) && node.value !== null && node.value !== '') node.value = maskValue(node.value)
}

function maskMapValues(node: unknown): void {
  if (!isMap(node)) return
  for (const item of node.items) maskScalar(item.value)
}

function kindOf(doc: Document): string {
  const k = doc.get('kind')
  return typeof k === 'string' ? k : ''
}

/** env[].value of every container list in the document. */
function maskEnvValues(doc: Document): void {
  visit(doc, {
    Pair(_, pair) {
      if (!isPair(pair) || !isScalar(pair.key) || pair.key.value !== 'env' || !isSeq(pair.value)) return
      for (const entry of pair.value.items) {
        if (isMap(entry)) maskScalar(entry.get('value', true))
      }
    },
  })
}

/**
 * The rendered manifest with Secret and ConfigMap data and env values masked,
 * plus the given secrets wherever they appear. null when it does not parse:
 * what cannot be read cannot be masked, so it is not shown.
 */
export function redactManifest(manifest: string, secrets: Iterable<string> = []): string | null {
  if (!manifest) return ''
  const docs = parseAllDocuments(manifest)
  if (!Array.isArray(docs)) return null
  const parts: string[] = []
  for (const doc of docs) {
    if (doc.errors.length) return null
    const kind = kindOf(doc)
    if (kind === 'Secret') {
      maskMapValues(doc.get('data', true))
      maskMapValues(doc.get('stringData', true))
    } else if (kind === 'ConfigMap') {
      maskMapValues(doc.get('data', true))
      maskMapValues(doc.get('binaryData', true))
    }
    maskEnvValues(doc)
    parts.push(doc.toString({ lineWidth: 0 }).trimEnd())
  }
  return maskOccurrences(parts.filter(p => p && p !== 'null').map(p => (p.startsWith('---') ? p : `---\n${p}`)).join('\n'), secrets)
}

