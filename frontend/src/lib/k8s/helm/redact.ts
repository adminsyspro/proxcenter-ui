import { createHmac, randomBytes } from 'node:crypto'
import { parseDocument, stringify, isMap, isPair, isScalar, isSeq, visit, type Document } from 'yaml'
import { manifestDocuments, manifestFits } from './manifestDocs'

// What a release shows to whoever may view the cluster, with what could be a
// secret masked: the explorer never serves a Secret, ConfigMap data or an
// environment value, and a release's values and manifest carry all three.
// A masked value reads [redacted:<8 hex>], an HMAC under a key drawn when the
// process starts: the same value masks the same way within the process, so a
// diff between two revisions shows that a secret changed without showing it,
// and nothing outside the process can test a guess against the mask.

const MASK_KEY = randomBytes(32)
const MIN_REPLACED_LENGTH = 4
/** Characters looked through for the secrets, all passes together: a second or two. */
const MAX_SEARCHED = 2e9

export function maskValue(value: unknown): string {
  return `[redacted:${createHmac('sha256', MASK_KEY).update(String(value)).digest('hex').slice(0, 8)}]`
}

const SENSITIVE_PARTS = [
  'pass', 'pwd', 'secret', 'token', 'apikey', 'accesskey', 'privatekey', 'credential', 'auth', 'salt', 'dsn',
  'connectionstring', 'license', 'kubeconfig', 'cookie',
]
const SENSITIVE_ENDINGS = ['key', 'cert', 'certificate', 'crt', 'pem', 'jwt', 'pw']
// Keys that name or point at a secret without holding it: secretName,
// tokenSecretRef, existingSecret, passwordKeyRef...
const REFERENCE_ENDINGS = ['name', 'names', 'ref', 'refs', 'namespace', 'selector', 'enabled']

/** A values key that looks like it holds a secret. */
export function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replaceAll(/[-_.]/g, '')
  if (k.startsWith('existing') || REFERENCE_ENDINGS.some(e => k.endsWith(e))) return false
  return SENSITIVE_PARTS.some(p => k.includes(p)) || SENSITIVE_ENDINGS.some(e => k.endsWith(e))
}

// Keys under which a custom object embeds a values document as text
// (HelmChart and HelmChartConfig valuesContent, Argo CD values).
const EMBEDDED_VALUES_KEY = /^values(content|yaml|object)?$/

/**
 * A custom object (HelmChart, HelmChartConfig, HelmRelease, Application...)
 * with what could be a secret masked, as a release's values are: its spec
 * and status by key, and the values documents it embeds as text parsed and
 * masked the same way. Its metadata is left to the explorer's own sanitising.
 */
export function redactCustomObject(obj: unknown): unknown {
  if (!isPlainObject(obj)) return obj
  const out: Record<string, unknown> = { ...obj }
  for (const k of ['spec', 'status', 'data']) {
    if (k in out) out[k] = redactValues(withEmbeddedValuesMasked(out[k]))
  }
  return out
}

function withEmbeddedValuesMasked(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withEmbeddedValuesMasked)
  if (!isPlainObject(v)) return v
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'string' && EMBEDDED_VALUES_KEY.test(k.toLowerCase().replaceAll(/[-_.]/g, ''))) out[k] = maskedValuesText(val)
    else out[k] = withEmbeddedValuesMasked(val)
  }
  return out
}

/** A values document given as text, with its secrets masked; a text that does not parse is masked whole. */
function maskedValuesText(text: string): string {
  try {
    const parsed = parseDocument(text)
    if (parsed.errors.length) return maskValue(text)
    const values = parsed.toJS()
    if (!isPlainObject(values) && !Array.isArray(values)) return text
    return stringify(redactValues(values), { lineWidth: 0 })
  } catch {
    return maskValue(text)
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// Where a chart takes environment variables: env, extraEnv, extraEnvVars,
// envVars, environment... Their values are masked as the manifest's are, the
// key above them saying nothing of what they hold (DATABASE_URL under `value`).
const ENV_KEY = /^(extra|additional|global|common|custom|default)?env(s|vars?|ironment)?$/

/** A values key under which a chart takes environment variables. */
export function isEnvKey(key: string): boolean {
  return ENV_KEY.test(key.toLowerCase().replaceAll(/[-_.]/g, ''))
}

// A URL that carries a password (scheme://user:password@host, or :password@).
const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i
// A flag or an assignment: --api-key=..., token=...
const ASSIGNMENT = /^-{0,2}([A-Za-z][\w.-]*)=([\s\S]+)$/

/** A text that holds a secret whatever key it sits under: a URL with its password, a flag that names one. */
export function holdsSecret(text: string): boolean {
  if (URL_WITH_PASSWORD.test(text)) return true
  const m = ASSIGNMENT.exec(text)
  return m !== null && (isSensitiveKey(m[1]) || URL_WITH_PASSWORD.test(m[2]))
}

/**
 * Strings and numbers under a sensitive key (at any depth) masked; `found`
 * collects them. Also masked: the values under a key that takes environment
 * variables (their names are kept), and any text that holds a secret by
 * itself (holdsSecret), under whatever key.
 */
export function redactValues(values: unknown, found: Set<string> = new Set(), sensitive = false, env = false): unknown {
  if (Array.isArray(values)) return values.map(v => redactValues(v, found, sensitive, env))
  if (isPlainObject(values)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(values)) {
      // Of an environment variable the name is shown, and where its value is read from (a reference, not a value).
      if (env && k === 'name' && !sensitive) out[k] = v
      else if (env && k === 'valueFrom') out[k] = redactValues(v, found, sensitive, false)
      else out[k] = redactValues(v, found, sensitive || env || isSensitiveKey(k), env || isEnvKey(k))
    }
    return out
  }
  const scalar = typeof values === 'string' || typeof values === 'number'
  if (scalar && String(values) !== '' && (sensitive || (typeof values === 'string' && holdsSecret(values)))) {
    found.add(String(values))
    return maskValue(values)
  }
  return values
}

/**
 * Every occurrence of the given secrets in a text masked, longest first. null
 * when that costs too much (secrets by the thousand in a text of several MiB):
 * a text that cannot be masked is not shown.
 */
export function maskOccurrences(text: string, secrets: Iterable<string>): string | null {
  const list = [...secrets].filter(s => s.length >= MIN_REPLACED_LENGTH).sort((a, b) => b.length - a.length)
  const most = 2 * text.length + (1 << 20)
  let searched = 0
  let out = text
  for (const s of list) {
    searched += out.length
    if (searched > MAX_SEARCHED) return null
    out = out.split(s).join(maskValue(s))
    if (out.length > most) return null
  }
  return out
}

function maskScalar(node: unknown): void {
  if (isScalar(node) && node.value !== null && node.value !== '') node.value = maskValue(node.value)
}

function maskMapValues(node: unknown): void {
  if (!isMap(node)) return
  for (const item of node.items) maskScalar(item.value)
}

/**
 * The data of every Secret and ConfigMap in the document, at any depth: a
 * `kind: List` (or any wrapper) holds them in its items.
 */
function maskSecretData(doc: Document): void {
  visit(doc, {
    Map(_, map) {
      const kind = map.get('kind')
      if (kind === 'Secret') {
        maskMapValues(map.get('data', true))
        maskMapValues(map.get('stringData', true))
      } else if (kind === 'ConfigMap') {
        maskMapValues(map.get('data', true))
        maskMapValues(map.get('binaryData', true))
      }
    },
  })
}

// In a release's notes: a value after a word that names a secret, on the same
// line ("admin password: x", "token = y", "master key: z"). The value stops at a blank.
const NOTES_SECRET = /\b(pass(?:word|wd|phrase)?|pwd|secret|token|(?:[a-z]+[ -])?key|credentials?)\b(\s*[:=]\s*)(["']?)([^\s"']{4,})\3/gi

/** A release's notes with the values already found and those given after a secret word masked. */
export function redactNotes(notes: string, found: Iterable<string> = []): string {
  const masked = maskOccurrences(notes, found)
  if (masked === null) return maskValue(notes)
  return masked.replace(NOTES_SECRET, (_m, word: string, sep: string, quote: string, value: string) =>
    value.startsWith('[redacted:') ? `${word}${sep}${quote}${value}${quote}` : `${word}${sep}${quote}${maskValue(value)}${quote}`)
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
 * plus the given secrets wherever they appear. null when it does not parse, or
 * costs too much to: what cannot be read cannot be masked, so it is not shown.
 */
export function redactManifest(manifest: string, secrets: Iterable<string> = []): string | null {
  if (!manifest) return ''
  if (!manifestFits(manifest)) return null
  const parts: string[] = []
  for (const doc of manifestDocuments(manifest)) {
    if (doc.errors.length) return null
    maskSecretData(doc)
    maskEnvValues(doc)
    parts.push(doc.toString({ lineWidth: 0 }).trimEnd())
  }
  return maskOccurrences(parts.filter(p => p && p !== 'null').map(p => (p.startsWith('---') ? p : `---\n${p}`)).join('\n'), secrets)
}

