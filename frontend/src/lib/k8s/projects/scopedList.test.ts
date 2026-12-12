import { describe, expect, it } from 'vitest'
import { listAcross, namespaceTarget, perNamespace } from './scopedList'

const member = { all: false as const, namespaces: new Set(['b', 'a']), projects: [{ id: 'p1', name: 'web' }] }

describe('namespaceTarget', () => {
  it('reads anywhere for the whole cluster, else one namespace of the scope or each of them', () => {
    expect(namespaceTarget({ all: true }, undefined)).toEqual({ all: true })
    expect(namespaceTarget(member, 'a')).toEqual({ namespaces: ['a'] })
    expect(namespaceTarget(member, 'kube-system')).toEqual({ denied: true })
    expect(namespaceTarget(member, undefined)).toEqual({ namespaces: ['a', 'b'] })
  })
})

describe('perNamespace', () => {
  it('runs a few at a time and keeps the order', async () => {
    let running = 0
    let peak = 0
    const names = Array.from({ length: 10 }, (_, i) => `ns${i}`)
    const out = await perNamespace(names, async ns => {
      running++
      peak = Math.max(peak, running)
      await new Promise(r => setTimeout(r, 1))
      running--
      return ns.toUpperCase()
    })
    expect(out).toEqual(names.map(n => n.toUpperCase()))
    expect(peak).toBeLessThanOrEqual(4)
    expect(await perNamespace([], async () => 1)).toEqual([])
  })
})

describe('listAcross', () => {
  it('merges the lists of the namespaces, keeping only the scope, truncated if one was', async () => {
    const r = await listAcross(member, ['a', 'b'], async ns => ({
      ok: true,
      value: { items: [{ namespace: ns, name: `${ns}-1` }, { name: 'cluster-wide' }], truncated: ns === 'b' },
    }))
    expect(r.ok).toBe(true)
    expect(r.value?.items.map(i => i.name)).toEqual(['a-1', 'b-1'])
    expect(r.value?.truncated).toBe(true)
  })

  it('fails whole when one namespace fails: a partial list would read as complete', async () => {
    const r = await listAcross(member, ['a', 'b'], async ns => (ns === 'b' ? { ok: false, errorCode: 'forbidden' } : { ok: true, value: { items: [], truncated: false } }))
    expect(r).toEqual({ ok: false, errorCode: 'forbidden' })
  })
})
