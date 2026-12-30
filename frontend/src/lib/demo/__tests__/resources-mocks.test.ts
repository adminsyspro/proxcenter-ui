import { describe, it, expect } from 'vitest'

import { demoResponse } from '../demo-api'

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

describe('resources demo readings', () => {
  it('the capacity forecast is a rule-based reading of the demo overview', async () => {
    const body = await demoGet('/api/v1/resources/forecast-insights?connectionId=demo-pve-cluster-001')

    expect(body.data.provider).toBe('basic')
    expect(Array.isArray(body.data.outlook)).toBe(true)
    expect(typeof body.data.summaryKey).toBe('string')
    expect(['low', 'medium', 'high']).toContain(body.data.dataConfidence)
    expect(body.data.historyDays).toBeGreaterThan(0)
  })

  it('the optimisation plan is a rule-based plan of the demo overview', async () => {
    const body = await demoGet('/api/v1/resources/optimization-plan')

    expect(body.data.provider).toBe('basic')
    expect(Array.isArray(body.data.items)).toBe(true)
    expect(body.data.items.length).toBeGreaterThan(0)
    expect(typeof body.data.summaryKey).toBe('string')
  })
})
