import { describe, it, expect } from 'vitest'
import { normalizeForCompare, diffLines, MAX_DIFF_LINES } from './yamlDiff'

describe('normalizeForCompare', () => {
  it('drops the fields Kubernetes writes for itself and keeps the configuration', () => {
    const yaml = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: web',
      '  uid: 123',
      '  resourceVersion: "77"',
      '  generation: 4',
      '  creationTimestamp: 2026-01-01T00:00:00Z',
      '  annotations:',
      '    deployment.kubernetes.io/revision: "3"',
      'spec:',
      '  replicas: 2',
      'status:',
      '  readyReplicas: 2',
    ].join('\n')
    expect(normalizeForCompare(yaml)).toBe('apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 2\n')
  })
  it('keeps annotations a person set', () => {
    const out = normalizeForCompare('metadata:\n  name: a\n  annotations:\n    team: shop\n    kubectl.kubernetes.io/last-applied-configuration: "{}"\n')
    expect(out).toBe('metadata:\n  name: a\n  annotations:\n    team: shop\n')
  })
  it('returns text that is not a YAML mapping unchanged', () => {
    expect(normalizeForCompare('just text')).toBe('just text')
    expect(normalizeForCompare('a: [')).toBe('a: [')
  })
})

describe('diffLines', () => {
  it('reports identical texts as unchanged', () => {
    const r = diffLines('a\nb\n', 'a\nb\n')
    expect(r.changes).toBe(0)
    expect(r.rows.map(x => x.type)).toEqual(['same', 'same'])
  })
  it('puts the two versions of a changed line face to face', () => {
    const r = diffLines('name: web\nimage: nginx:1\nreplicas: 2', 'name: web\nimage: nginx:2\nreplicas: 2')
    expect(r.rows).toEqual([
      { type: 'same', left: 'name: web', right: 'name: web' },
      { type: 'changed', left: 'image: nginx:1', right: 'image: nginx:2' },
      { type: 'same', left: 'replicas: 2', right: 'replicas: 2' },
    ])
    expect(r.changes).toBe(1)
  })
  it('shows lines present on one side only', () => {
    const r = diffLines('a\nb\nc', 'a\nc\nd')
    expect(r.rows).toEqual([
      { type: 'same', left: 'a', right: 'a' },
      { type: 'removed', left: 'b', right: undefined },
      { type: 'same', left: 'c', right: 'c' },
      { type: 'added', left: undefined, right: 'd' },
    ])
  })
  it('lets a shared end line face a middle line, as a full table does', () => {
    const r = diffLines('S\nS', 'R\nS')
    expect(r.rows).toEqual([
      { type: 'added', right: 'R' },
      { type: 'same', left: 'S', right: 'S' },
      { type: 'removed', left: 'S' },
    ])
    expect(r.changes).toBe(2)
  })
  it('keeps the rows of a full table on a YAML with repeated keys', () => {
    const r = diffLines('a:\na:\n  enabled: true\na:\n  enabled: false', 'c:\na:\n  enabled: true\na:\n  enabled: false')
    expect(r.rows).toEqual([
      { type: 'added', right: 'c:' },
      { type: 'same', left: 'a:', right: 'a:' },
      { type: 'removed', left: 'a:' },
      { type: 'same', left: '  enabled: true', right: '  enabled: true' },
      { type: 'same', left: 'a:', right: 'a:' },
      { type: 'same', left: '  enabled: false', right: '  enabled: false' },
    ])
    expect(r.changes).toBe(2)
    expect(r.truncated).toBe(false)
  })
  it('cuts a differing middle longer than the cap and says so', () => {
    const left = Array.from({ length: MAX_DIFF_LINES + 5 }, (_, i) => `l${i}`).join('\n')
    const right = Array.from({ length: MAX_DIFF_LINES + 5 }, (_, i) => `r${i}`).join('\n')
    const r = diffLines(left, right)
    expect(r.truncated).toBe(true)
    expect(r.rows).toHaveLength(MAX_DIFF_LINES)
    expect(r.changes).toBe(MAX_DIFF_LINES)
  })
  it('caps only the differing middle: shared start and end lines are never cut', () => {
    const lines = Array.from({ length: 2090 }, (_, i) => `key${i}: v${i}`)
    const changed = [...lines]
    changed[2049] = 'key2049: other'
    const r = diffLines(lines.join('\n'), changed.join('\n'))
    expect(r.truncated).toBe(false)
    expect(r.changes).toBe(1)
    expect(r.rows).toHaveLength(2090)
    expect(r.rows[2049]).toEqual({ type: 'changed', left: 'key2049: v2049', right: 'key2049: other' })
    expect(r.rows[2089]).toEqual({ type: 'same', left: 'key2089: v2089', right: 'key2089: v2089' })
  })
  it('compares identical texts far beyond the cap without cutting them', () => {
    const text = Array.from({ length: 5000 }, (_, i) => `l${i}`).join('\n') + '\n'
    const r = diffLines(text, text)
    expect(r.truncated).toBe(false)
    expect(r.changes).toBe(0)
    expect(r.rows).toHaveLength(5000)
  })
  it('keeps the shared end after a middle that fits, and the rows past the cap away when it does not', () => {
    const head = Array.from({ length: 3000 }, (_, i) => `h${i}`)
    const r = diffLines([...head, 'a', 'tail'].join('\n'), [...head, 'b', 'c', 'tail'].join('\n'))
    expect(r.truncated).toBe(false)
    expect(r.rows.slice(3000)).toEqual([
      { type: 'changed', left: 'a', right: 'b' },
      { type: 'added', left: undefined, right: 'c' },
      { type: 'same', left: 'tail', right: 'tail' },
    ])
    const wide = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, i) => `x${i}`)
    const cut = diffLines(['top', ...wide, 'end'].join('\n'), ['top', 'end'].join('\n'))
    expect(cut.truncated).toBe(true)
    expect(cut.rows[0]).toEqual({ type: 'same', left: 'top', right: 'top' })
    expect(cut.rows.at(-1)?.type).toBe('removed')
    expect(cut.rows).toHaveLength(1 + MAX_DIFF_LINES)
  })
})

describe('unifiedHunks', () => {
  it('lays a diff out as GitHub does: removed then added, both line numbers, 3 lines of context, the rest folded', async () => {
    const { diffLines: diff, unifiedHunks: hunks } = await import('./yamlDiff')
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n')
    const after = ['a', 'b', 'c', 'd', 'e', 'F', 'g', 'h', 'i', 'j', 'k'].join('\n')
    const u = hunks(diff(before, after).rows)
    expect([u.added, u.removed]).toEqual([2, 1])
    expect(u.hunks).toHaveLength(1)
    expect(u.hunks[0].hiddenBefore).toBe(2)
    expect(u.hunks[0].lines.map(l => `${l.type === 'added' ? '+' : l.type === 'removed' ? '-' : ' '}${l.text} ${l.oldNo ?? ''}/${l.newNo ?? ''}`)).toEqual([
      ' c 3/3', ' d 4/4', ' e 5/5', '-f 6/', '+F /6', ' g 7/7', ' h 8/8', ' i 9/9', ' j 10/10', '+k /11',
    ])
    expect(u.hiddenAfter).toBe(0)
  })

  it('splits far apart changes into hunks and counts what is folded between them', async () => {
    const { diffLines: diff, unifiedHunks: hunks } = await import('./yamlDiff')
    const lines = Array.from({ length: 20 }, (_, i) => `l${i}`)
    const changed = lines.map((l, i) => (i === 1 || i === 18 ? `${l}!` : l))
    const u = hunks(diff(lines.join('\n'), changed.join('\n')).rows)
    expect(u.hunks.map(h => h.hiddenBefore)).toEqual([0, 10])
    expect(u.hiddenAfter).toBe(0)
  })
})
