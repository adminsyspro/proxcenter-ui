import { describe, it, expect } from 'vitest'

import { demoResponse } from '../demo-api'
import { effectiveHasFeature, Features } from '@/lib/license/features'

const demoGet = async (path: string): Promise<any> => {
  const prev = process.env.DEMO_MODE
  process.env.DEMO_MODE = 'true'
  try {
    const res = await demoResponse(new Request(`http://localhost${path}`))
    return res ? await res.json() : null
  } finally {
    process.env.DEMO_MODE = prev
  }
}

describe('demo: the Kubernetes add-on', () => {
  it('the license status grants the kubernetes option with 50 nodes', async () => {
    const status = await demoGet('/api/v1/license/status')
    expect(status.options).toContain('kubernetes')
    expect(status.option_quantities).toEqual({ kubernetes: 50 })
    expect(effectiveHasFeature(status, Features.KUBERNETES)).toBe(true)
  })
  it('the license features carry the option and its quantity too', async () => {
    const features = await demoGet('/api/v1/license/features')
    expect(features.data.options).toContain('kubernetes')
    expect(features.data.option_quantities).toEqual({ kubernetes: 50 })
  })
  it('the license tab lists the K8S add-on key with its quantity', async () => {
    const { imports } = await demoGet('/api/v1/license/imports')
    const k8s = imports.find((i: any) => i.capabilities?.includes('kubernetes'))
    expect(k8s).toMatchObject({ type: 'option', quantities: { kubernetes: 50 } })
  })
  it('the node quota answers the fleet nodes against 50, under the banner threshold', async () => {
    const quota = await demoGet('/api/v1/k8s/node-quota')
    const { clusters } = await demoGet('/api/v1/k8s/clusters')
    const nodes = clusters.reduce((n: number, c: any) => n + (c.healthDetail?.nodesTotal ?? 0), 0)
    expect(quota).toEqual({ licensed: 50, used: nodes })
    expect(nodes).toBeLessThan(40)
  })
})
