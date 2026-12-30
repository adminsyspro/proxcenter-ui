import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, stringify, visit, type Alias, type Document, type DocumentOptions, type Node, type Pair, type ParseOptions, type Scalar, type SchemaOptions, type Tags, type YAMLMap } from 'yaml'

// What a user changed in a chart's values, and the way back. No server-only
// import here: the chart screen runs these in the browser (restoreMasks, which
// needs the masking key, lives in restoreMasks.ts).
// valuesDelta: the edited values.yaml reduced to what Helm must be told, Helm
//   merging it into the chart's defaults as coalesceValues does (maps merge key
//   by key, a list or a scalar replaces, null removes a default).
// applyOverrides: those values carried onto another version's values.yaml,
//   keeping its comments, for an upgrade.

export const MASK_RE = /^\[redacted:[0-9a-f]{8}\]$/
export type Path = (string | number)[]

type Values = Record<string, unknown>

// Helm reads values with go-yaml v2: YAML 1.1 (0644 is octal, yes/on are
// booleans, << merges) but timestamps and sexagesimal numbers stay strings.
function goYamlTags(tags: Tags): Tags {
  return tags.filter(t => typeof t !== 'object' || !(t.tag === 'tag:yaml.org,2002:timestamp' || t.format === 'TIME'))
}

/** The YAML options that read and write values as Helm does. */
export const HELM_YAML: ParseOptions & DocumentOptions & SchemaOptions = { version: '1.1', customTags: goYamlTags }

function isPlainObject(v: unknown): v is Values {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** An own property, set as data even when the key is __proto__. */
function setOwn(obj: Values, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b)
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  const ka = Object.keys(a)
  return ka.length === Object.keys(b).length && ka.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
}

/** A values file as a mapping: empty or comment-only is {}, anything else that is not a mapping is null. */
function parseValues(text: string): Values | null {
  try {
    const doc = parseDocument(text, HELM_YAML)
    if (doc.errors.length) return null
    const js: unknown = doc.toJS()
    if (js === null || js === undefined) return {}
    return isPlainObject(js) ? js : null
  } catch {
    return null
  }
}

/** The delta entry for one key of the edited map, if its value differs from the default. */
function diffKey(delta: Values, key: string, d: unknown, e: unknown): void {
  if (isPlainObject(d) && isPlainObject(e)) {
    const sub = diffMaps(d, e)
    // An empty sub-delta still counts when the maps differ: the default
    // carries nulls the user left out, and only a map sent here drops them.
    if (Object.keys(sub).length || !deepEqual(d, e)) setOwn(delta, key, sub)
  } else if (e === null) {
    if (d !== null && d !== undefined) setOwn(delta, key, null)
  } else if (!deepEqual(d, e)) {
    setOwn(delta, key, e)
  }
}

/** What turns `defaults` into `edited` once coalesced; null removes a default. */
function diffMaps(defaults: Values, edited: Values): Values {
  const delta: Values = {}
  for (const k of Object.keys(defaults)) {
    // A null default is dropped by the coalesce anyway: nothing to remove.
    if (!Object.hasOwn(edited, k) && defaults[k] !== null) setOwn(delta, k, null)
  }
  for (const k of Object.keys(edited)) {
    diffKey(delta, k, Object.hasOwn(defaults, k) ? defaults[k] : undefined, edited[k])
  }
  return delta
}

/** The values to send Helm: keys that differ from the default, a different list whole, a default key the user removed as null. */
export function valuesDelta(defaultsYaml: string, editedYaml: string): { ok: true; delta: Record<string, unknown> } | { ok: false; error: 'invalid_values' } {
  const defaults = parseValues(defaultsYaml)
  const edited = parseValues(editedYaml)
  if (!defaults || !edited) return { ok: false, error: 'invalid_values' }
  return { ok: true, delta: diffMaps(defaults, edited) }
}

/** A map key as toJS names it: 80 and "80" are the same key. */
function keyName(key: unknown): string {
  return String(isScalar(key) ? key.value : key)
}

function isMergeKey(key: unknown): boolean {
  if (!isScalar(key)) return false
  if (typeof key.value === 'symbol') return key.value.description === '<<'
  return key.value === '<<' && (!key.type || key.type === 'PLAIN')
}

/**
 * Every alias replaced by a copy of what it points to, anchors dropped: each
 * path then edits one place only. A target precedes its aliases, so in document
 * order it is already expanded when copied; an alias inside its own anchor
 * throws.
 */
function expandAliases(doc: Document): void {
  const anchors = new Map<string, Node>()
  const targets = new Map<Alias, Node>()
  visit(doc, {
    Node(_, node) {
      if (isAlias(node)) {
        const target = anchors.get(node.source)
        if (!target) throw new Error('unresolved alias')
        targets.set(node, target)
      } else if (node.anchor) {
        anchors.set(node.anchor, node)
      }
    },
  })
  const open = new Set<unknown>()
  const expand = (node: unknown): unknown => {
    if (isAlias(node)) {
      const target = targets.get(node)
      if (!target || open.has(target)) throw new Error('recursive alias')
      return target.clone()
    }
    if (isMap(node) || isSeq(node)) {
      open.add(node)
      node.items = node.items.map(item => {
        if (!isPair(item)) return expand(item)
        item.key = expand(item.key)
        item.value = expand(item.value)
        return item
      })
      open.delete(node)
    }
    return node
  }
  doc.contents = expand(doc.contents) as Node
  visit(doc, {
    Node(_, node) {
      if (!isAlias(node)) delete node.anchor
    },
  })
}

/** The pairs a << key brings that the map does not already have; `seen` grows with them. */
function mergedPairs(value: unknown, seen: Set<string>): Pair[] {
  const out: Pair[] = []
  const sources = isSeq(value) ? value.items : [value]
  for (const source of sources) {
    if (!isMap(source)) continue
    for (const p of source.items) {
      const name = keyName(p.key)
      if (seen.has(name)) continue
      seen.add(name)
      out.push(p.clone())
    }
  }
  return out
}

/** Every << merge written out as the keys it brings, the map's own keys and earlier sources winning. */
function flattenMerges(node: unknown): void {
  if (isSeq(node)) for (const item of node.items) flattenMerges(item)
  if (!isMap(node)) return
  for (const pair of node.items) flattenMerges(pair.value)
  const seen = new Set(node.items.filter(p => !isMergeKey(p.key)).map(p => keyName(p.key)))
  const items: Pair[] = []
  for (const pair of node.items) {
    if (isMergeKey(pair.key)) items.push(...mergedPairs(pair.value, seen))
    else items.push(pair)
  }
  node.items = items
}

function isScalarValue(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

function findPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find(p => keyName(p.key) === key)
}

function setValue(doc: Document, map: YAMLMap, pair: Pair | undefined, key: string, value: unknown): void {
  const node = doc.createNode(value)
  if (pair) pair.value = node
  else map.items.push(doc.createPair(key, node))
}

/** A scalar overridden in place: its node and comments stay. */
function setScalar(node: Scalar, v: string | number | boolean): void {
  // A tag or a style chosen for a value of another type would change how the new value reads back.
  if (typeof node.value !== typeof v) {
    delete node.tag
    delete node.type
    delete node.format
  }
  node.value = v
}

function applyOne(doc: Document, map: YAMLMap, k: string, v: unknown): void {
  const pair = findPair(map, k)
  if (v === null) {
    if (pair) map.items.splice(map.items.indexOf(pair), 1)
  } else if (isPlainObject(v)) {
    // A map merges into a map; it replaces anything else (scalar, list, null, absent).
    if (pair && isMap(pair.value)) applyAt(doc, pair.value, v)
    else setValue(doc, map, pair, k, v)
  } else if (pair && isScalar(pair.value) && isScalarValue(v)) {
    setScalar(pair.value, v)
  } else {
    setValue(doc, map, pair, k, v)
  }
}

function applyAt(doc: Document, map: YAMLMap, overrides: Values): void {
  for (const k of Object.keys(overrides)) applyOne(doc, map, k, overrides[k])
}

/** A version's values.yaml with the user's values carried onto it, comments kept. */
export function applyOverrides(defaultsYaml: string, overrides: Record<string, unknown>): string {
  if (!Object.keys(overrides).length) return defaultsYaml
  const fallback = () => stringify(overrides, { ...HELM_YAML, lineWidth: 0 })
  if (!defaultsYaml.trim()) return fallback()
  const doc: Document = parseDocument(defaultsYaml, HELM_YAML)
  if (doc.errors.length) return fallback()
  if (doc.contents === null || (isScalar(doc.contents) && doc.contents.value === null)) {
    // Comment-only values: they stay, the overrides become the mapping.
    const comment = doc.contents?.commentBefore ?? doc.contents?.comment
    const root = doc.createNode({})
    if (comment) root.commentBefore = comment
    doc.contents = root
  } else if (!isMap(doc.contents)) {
    return fallback()
  }
  try {
    // toJS first: it bounds alias expansion (maxAliasCount) and rejects a bad
    // merge before the tree is copied out.
    doc.toJS()
    expandAliases(doc)
  } catch {
    return fallback()
  }
  flattenMerges(doc.contents)
  applyAt(doc, doc.contents as YAMLMap, overrides)
  return doc.toString({ lineWidth: 0 })
}
