import { describe, it, expect } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { HELM_YAML, valuesDelta, applyOverrides } from './overrides'
import { coalesceValues } from './values'

// Values read as Helm reads them (YAML 1.1, see HELM_YAML).
const parse = (text: string): unknown => parseYaml(text, HELM_YAML)

const MASK = '[redacted:0a1b2c3d]'

const ALIAS_BOMB = [
  'a: &a [x, x, x, x, x, x, x, x, x, x]',
  'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]',
  'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]',
  'd: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]',
  'e: &e [*d, *d, *d, *d, *d, *d, *d, *d, *d, *d]',
  'f: &f [*e, *e, *e, *e, *e, *e, *e, *e, *e, *e]',
  'g: *f',
].join('\n')
const MERGED = 'base: &b\n  x: 1\n  y: 2\nsvc:\n  <<: *b\n  y: 3\n'

function deltaOf(defaults: string, edited: string): Record<string, unknown> {
  const r = valuesDelta(defaults, edited)
  if (r.ok === false) throw new Error(`unexpected ${(r as { error: string }).error}`)
  return (r as { delta: Record<string, unknown> }).delta
}

describe('valuesDelta', () => {
  it('keeps only the keys that differ from the default', () => {
    expect(deltaOf('a: 1\nb:\n  c: 2\n', 'a: 1\nb:\n  c: 3\n')).toEqual({ b: { c: 3 } })
  })
  it('sends null for a default key the user removed', () => {
    expect(deltaOf('a: 1\nb: 2', 'a: 1')).toEqual({ b: null })
  })
  it('sends a changed list whole', () => {
    expect(deltaOf('l: [1,2]', 'l: [1,2,3]')).toEqual({ l: [1, 2, 3] })
    expect(deltaOf('l: [1,2,3]', 'l: [1,2]')).toEqual({ l: [1, 2] })
  })
  it('compares parsed values, not text: key order, 1 and 1.0, flow and block styles', () => {
    expect(deltaOf('a: 1\nb:\n  c: 2\n  d: x\n', 'b:\n  d: "x"\n  c: 2.0\na: 1\n')).toEqual({})
    expect(deltaOf('l:\n  - 1\n  - 2\nm: {x: 1}\n', 'l: [1, 2]\nm:\n  x: 1\n')).toEqual({})
  })
  it('is empty for empty or comment-only values on both sides', () => {
    expect(deltaOf('', '')).toEqual({})
    expect(deltaOf('# x\n', '# y\n')).toEqual({})
    expect(deltaOf('', '  \n')).toEqual({})
  })
  it('takes everything edited when the chart has no values', () => {
    expect(deltaOf('# nothing\n', 'a: 1\nb: {c: 2}\n')).toEqual({ a: 1, b: { c: 2 } })
  })
  it('refuses a root that is not a mapping, and broken YAML', () => {
    expect(valuesDelta('a: 1', '- x')).toEqual({ ok: false, error: 'invalid_values' })
    expect(valuesDelta('a: 1', 'just a string')).toEqual({ ok: false, error: 'invalid_values' })
    expect(valuesDelta('a: 1', 'a: [')).toEqual({ ok: false, error: 'invalid_values' })
    expect(valuesDelta('a: [', 'a: 1')).toEqual({ ok: false, error: 'invalid_values' })
    expect(valuesDelta('a: 1', 'a: 1\na: 2\n')).toEqual({ ok: false, error: 'invalid_values' })
    expect(valuesDelta('a: 1', 'a: 1\n---\nb: 2\n')).toEqual({ ok: false, error: 'invalid_values' })
  })
  it('treats a key the user set to null as removed', () => {
    expect(deltaOf('a: 1\nb: 2\n', 'a: 1\nb: null\n')).toEqual({ b: null })
    expect(deltaOf('a: 1\n', 'a: 1\nc: ~\n')).toEqual({})
    expect(deltaOf('a: null\n', 'a: ~\n')).toEqual({})
  })
  it('reads values as Helm does: YAML 1.1 octal, booleans and merge keys', () => {
    expect(deltaOf('defaultMode: 0644\n', 'defaultMode: 0600\n')).toEqual({ defaultMode: 384 })
    expect(deltaOf('vols: [{defaultMode: 0644}]\n', 'vols: [{defaultMode: 0644}, {defaultMode: 0644}]\n')).toEqual({ vols: [{ defaultMode: 420 }, { defaultMode: 420 }] })
    expect(deltaOf('enabled: true\nweb: false\n', 'enabled: yes\nweb: off\n')).toEqual({})
    expect(deltaOf('enabled: false\n', 'enabled: on\n')).toEqual({ enabled: true })
    expect(deltaOf(MERGED, 'base: {x: 1, y: 2}\nsvc: {x: 1, y: 3}\n')).toEqual({})
    expect(deltaOf(MERGED, MERGED.replace('  y: 3', '  y: 3\n  x: 5'))).toEqual({ svc: { x: 5 } })
  })
  it('keeps timestamps and h:mm values as strings, as go-yaml does', () => {
    expect(deltaOf('', 'd: 2001-12-14\np: 22:22\nf: 1:30.5\n')).toEqual({ d: '2001-12-14', p: '22:22', f: '1:30.5' })
  })
  it('refuses an alias bomb quickly', () => {
    const t0 = Date.now()
    expect(valuesDelta(ALIAS_BOMB, 'a: 1\n')).toEqual({ ok: false, error: 'invalid_values' })
    expect(Date.now() - t0).toBeLessThan(2000)
  })
  it('needs no entry for a null default the user left out', () => {
    expect(deltaOf('a: null\nb: 1\n', 'b: 1\n')).toEqual({})
  })
  it('replaces a map by a scalar and the reverse', () => {
    expect(deltaOf('a:\n  b: 1\n', 'a: flat\n')).toEqual({ a: 'flat' })
    expect(deltaOf('a: flat\n', 'a:\n  b: 1\n')).toEqual({ a: { b: 1 } })
  })
  it('keeps a key named __proto__ as data, never as a prototype', () => {
    const d = deltaOf('a: 1\n', '__proto__:\n  polluted: true\na: 1\n')
    expect(Object.hasOwn(d, '__proto__')).toBe(true)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(d)).toBe(Object.prototype)
  })

  // Helm merges the delta into the chart's defaults (coalesce): what it computes
  // must be what the user wrote, whatever they wrote.
  const roundTrips: [string, string, string][] = [
    ['changed scalar', 'a: 1\nb:\n  c: 2\n', 'a: 1\nb:\n  c: 3\n'],
    ['removed key', 'a: 1\nb: 2', 'a: 1'],
    ['longer list', 'l: [1,2]', 'l: [1,2,3]'],
    ['reordered keys', 'a: 1\nb: 2\n', 'b: 2\na: 1\n'],
    ['both empty', '', ''],
    ['comments only', '# x\n', '# y\n'],
    ['null default left out', 'a: null\nb: 1\n', 'b: 1\n'],
    ['nested null default left out', 'm:\n  a: null\n  b: 1\n', 'm:\n  b: 1\n'],
    ['nested null default only', 'm:\n  a: null\n', 'm: {}\n'],
    ['emptied map', 'm:\n  a: 1\n  b: 2\n', 'm: {}\n'],
    ['map to scalar', 'a:\n  b: 1\n', 'a: flat\n'],
    ['scalar to map', 'a: flat\n', 'a:\n  b: 1\n'],
    ['null default to value', 'a: ~\n', 'a:\n  b: 1\n'],
    ['list to map', 'a: [1]\n', 'a:\n  x: 1\n'],
    ['everything removed', 'a: 1\nb:\n  c: [1]\n', '{}\n'],
    ['new nested keys', 'a: 1\n', 'a: 1\nz:\n  y:\n    x: [a, b]\n'],
    ['deep change', 'image:\n  repository: nginx\n  tag: "1.27"\n  pull: {policy: IfNotPresent, secrets: []}\nreplicas: 1\n', 'image:\n  repository: nginx\n  tag: "1.29"\n  pull: {policy: Always, secrets: [s]}\nreplicas: 3\nextra: true\n'],
    ['type change at same key', 'a: "1"\nb: true\n', 'a: 1\nb: "true"\n'],
    ['octal mode', 'mode: 0644\n', 'mode: 0600\n'],
    ['yes to quoted yes', 'a: yes\n', 'a: "yes"\n'],
    ['merge key', MERGED, MERGED.replace('  y: 3', '  y: 4\n  z: 1')],
  ]
  it.each(roundTrips)('round-trips through coalesce: %s', (_name, defaults, edited) => {
    const delta = deltaOf(defaults, edited)
    expect(coalesceValues(parse(defaults) ?? {}, delta)).toEqual(parse(edited) ?? {})
  })
})

describe('applyOverrides', () => {
  it('keeps the comments of the chart values', () => {
    const out = applyOverrides('# doc\na: 1 # note\nb: 2\n', { a: 5 })
    expect(out).toContain('# doc')
    expect(out).toContain('a: 5 # note')
    expect(out).toContain('b: 2')
  })
  it('adds a key the chart does not have', () => {
    // "y" is quoted: unquoted, YAML 1.1 (Helm) would read the key as true.
    const out = applyOverrides('a: 1\n', { z: { y: 1 } })
    expect(out).toContain('z:\n  "y": 1')
    expect(parse(out)).toEqual({ a: 1, z: { y: 1 } })
    expect(applyOverrides('a: 1\n', { z: { w: 1 } })).toContain('z:\n  w: 1')
  })
  it('removes a key set to null', () => {
    expect(parse(applyOverrides('a: 1\nb: 2\n', { b: null }))).toEqual({ a: 1 })
  })
  it('stringifies the overrides when the chart has no values', () => {
    expect(parse(applyOverrides('', { a: 1, b: { c: [1, 2] } }))).toEqual({ a: 1, b: { c: [1, 2] } })
  })
  it('keeps the comments of a comment-only values file', () => {
    const out = applyOverrides('# set what you need\n', { a: 1 })
    expect(out).toContain('# set what you need')
    expect(parse(out)).toEqual({ a: 1 })
  })
  it('leaves the chart values untouched when there is nothing to report', () => {
    expect(applyOverrides('', {})).toBe('')
    expect(applyOverrides('# x\na: 1 # y\n', {})).toBe('# x\na: 1 # y\n')
  })
  it('quotes a string that YAML 1.1 would read as another type', () => {
    const out = applyOverrides('a: 1\nb: x\n', { a: 'yes', b: 'on', c: 'off', d: '0644' })
    expect(parse(out)).toEqual({ a: 'yes', b: 'on', c: 'off', d: '0644' })
    expect(out).toMatch(/a: ["']yes["']/)
    expect(out).not.toContain('%YAML')
    expect(parse(applyOverrides('', { a: 'yes' }))).toEqual({ a: 'yes' })
  })
  it('matches a numeric key of the chart with the same key from JSON', () => {
    const out = applyOverrides('ports:\n  80: http # main\n  443: https\n', { ports: { '80': 'web', '443': null } })
    expect(parse(out)).toEqual({ ports: { 80: 'web' } })
    expect(out).toContain('80: web # main')
    expect(out.match(/80/g)).toHaveLength(1)
  })
  it('falls back to the overrides alone on an alias bomb, quickly', () => {
    const t0 = Date.now()
    expect(parse(applyOverrides(ALIAS_BOMB, { z: 1 }))).toEqual({ z: 1 })
    expect(Date.now() - t0).toBeLessThan(2000)
  })
  it('falls back to the overrides alone on an alias inside its own anchor', () => {
    expect(parse(applyOverrides('a: &a\n  b: *a\n', { c: 1 }))).toEqual({ c: 1 })
  })
  it('does not fold long lines', () => {
    const long = 'x'.repeat(200)
    expect(applyOverrides('a: 1\nb: 2\n', { a: long })).toContain(`a: ${long}\n`)
  })
  it('takes the overrides alone when the chart values do not parse as a mapping', () => {
    expect(parse(applyOverrides('a: [', { a: 1 }))).toEqual({ a: 1 })
    expect(parse(applyOverrides('- x\n', { a: 1 }))).toEqual({ a: 1 })
  })

  // What the edited file parses to must be what Helm would compute from the
  // chart's defaults and the overrides.
  const cases: [string, string, Record<string, unknown>][] = [
    ['scalar', '# doc\na: 1 # note\nb: 2\n', { a: 5 }],
    ['nested new', 'a: 1\n', { z: { y: 1 } }],
    ['null removes', 'a: 1\nb:\n  c: 2\n  d: 3\n', { b: { c: null } }],
    ['null on missing path', 'a: 1\n', { x: { y: null }, z: null }],
    ['list is a leaf', 'l:\n  - a # first\n  - b\n', { l: ['c'] }],
    ['empty map merges', 'm:\n  a: 1\n', { m: {} }],
    ['empty map replaces a scalar', 'm: 1\n', { m: {} }],
    ['map over scalar', 'a: flat # c\n', { a: { b: 1 } }],
    ['map over null', 'a:\n', { a: { b: 1, c: null } }],
    ['map over list', 'a: [1, 2]\n', { a: { b: 1 } }],
    ['scalar over map', 'a:\n  b: 1\n', { a: 'flat' }],
    ['quoted string to number', 'a: "1"\n', { a: 1 }],
    ['number to numeric string', 'a: 1\n', { a: '1' }],
    ['bool to string', 'a: true\n', { a: 'true' }],
    ['tagged string to number', 'a: !!str 1\n', { a: 2 }],
    ['null to string', 'a: ~\n', { a: 'x' }],
    ['multi-line string', 'a: |\n  one\n  two\n', { a: 'three\nfour\n' }],
    ['key with a dot', '"a.b": 1\n', { 'a.b': 2 }],
    ['mask string', 'p: x\n', { p: MASK }],
    ['anchored map edited through an alias', 'base: &b\n  x: 1\n  y: 2\nother: *b\n', { other: { x: 9 } }],
    ['anchored map edited at its anchor', 'base: &b\n  x: 1\nother: *b\n', { base: { x: 9 } }],
    ['alias replaced by a scalar', 'base: &b 1\nother: *b\n', { other: 2 }],
    ['nested alias', 'a: &a {x: 1}\nb: &b {y: *a}\nc: *b\n', { c: { y: { x: 2 } } }],
    ['merged key set', MERGED, { svc: { x: 5 } }],
    ['merged key removed', MERGED, { svc: { x: null } }],
    ['merge source edited', MERGED, { base: { x: 9 } }],
    ['merge from a list', 'a: &a {x: 1}\nb: &b {x: 2, y: 2}\nc:\n  <<: [*a, *b]\n', { c: { z: 1 } }],
    ['octal kept', 'mode: 0644\nother: 1\n', { other: 2 }],
    ['numeric key', 'ports:\n  80: http\n', { ports: { '80': 'web' } }],
    ['numeric key removed', 'ports:\n  80: http\n  81: x\n', { ports: { '80': null } }],
    ['yes string', 'a: true\n', { a: 'yes' }],
  ]
  it.each(cases)('parses to the coalesced values: %s', (_name, defaults, overrides) => {
    expect(parse(applyOverrides(defaults, overrides))).toEqual(coalesceValues(parse(defaults), overrides))
  })

  it('round-trips with valuesDelta', () => {
    const defaults = '# chart\nimage:\n  repository: nginx # repo\n  tag: "1.27"\nreplicas: 1\nauth:\n  password: ""\n'
    const edited = 'image:\n  repository: nginx\n  tag: "1.29"\nauth:\n  password: s3cret\nextra:\n  - a\n'
    const out = applyOverrides(defaults, deltaOf(defaults, edited))
    expect(parse(out)).toEqual(parse(edited))
    expect(out).toContain('# chart')
    expect(out).toContain('repository: nginx # repo')
  })
})
