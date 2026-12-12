import { describe, expect, it } from 'vitest'

import { bucketK8sPods } from './k8sTreePods'

import type { ResourceListItem } from '@/lib/k8s/types'

const pod = (name: string, namespace: string | undefined, node?: string) =>
  ({ kind: 'pod', name, namespace, uid: name, summary: node ? { node } : {} }) as unknown as ResourceListItem

describe('bucketK8sPods', () => {
  it('groups the pods by node and by namespace', () => {
    const { byNode, byNamespace } = bucketK8sPods([
      pod('a', 'web', 'n1'),
      pod('b', 'web', 'n2'),
      pod('c', 'shop', 'n1'),
    ])
    expect(Object.keys(byNode)).toEqual(['n1', 'n2'])
    expect(byNode.n1.map(p => p.name)).toEqual(['a', 'c'])
    expect(byNamespace.web.map(p => p.name)).toEqual(['a', 'b'])
    expect(byNamespace.shop.map(p => p.name)).toEqual(['c'])
  })

  it('keeps an unscheduled pod under its namespace only', () => {
    const { byNode, byNamespace } = bucketK8sPods([pod('pending', 'web')])
    expect(byNode).toEqual({})
    expect(byNamespace.web.map(p => p.name)).toEqual(['pending'])
  })

  it('returns empty buckets for no pod', () => {
    expect(bucketK8sPods([])).toEqual({ byNode: {}, byNamespace: {} })
  })
})
