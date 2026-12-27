import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { demoResponse } from '../demo-api'

const templates = async (tenant?: string): Promise<any[]> => {
  const headers = tenant ? { cookie: `demo-tenant=${tenant}` } : undefined
  const res = await demoResponse(new Request('http://localhost/api/v1/vms?templates=1', { headers }))

  return (await res!.json()).data.vms
}

describe('Proxmox templates in demo mode (roadmap#182)', () => {
  beforeEach(() => { vi.stubEnv('DEMO_MODE', 'true') })
  afterEach(() => { vi.unstubAllEnvs() })

  it('gives the provider templates of both clusters, with what the tab shows', async () => {
    const rows = await templates()

    expect(rows.length).toBeGreaterThan(5)
    expect(new Set(rows.map(r => r.id)).size).toBe(rows.length)
    expect(new Set(rows.map(r => r.connectionName))).toEqual(new Set(['Production Cluster', 'DR Cluster (GRA)']))
    for (const row of rows) {
      expect(row).toMatchObject({ template: true, scope: 'cluster', node: expect.any(String), ostype: expect.any(String) })
      expect(row.diskGb).toBeGreaterThan(0)
    }
    expect(rows.find(r => r.name === 'tpl-win2022')).toMatchObject({ ostype: 'win11', bios: 'ovmf' })
    expect(rows.find(r => r.type === 'lxc')).toMatchObject({ ostype: 'alpine', bios: null })
  })

  it.each([['acme', 2], ['globex', 1], ['initech', 1]])('shows %s the templates of its own pool alone', async (slug, count) => {
    const rows = await templates(`demo-tenant-${slug}`)

    expect(rows).toHaveLength(count as number)
    expect(rows.every(r => r.pool.startsWith(`vdc-${slug}-`))).toBe(true)
  })

  it('leaves the full guest list as it was', async () => {
    const res = await demoResponse(new Request('http://localhost/api/v1/vms'))
    const { vms } = (await res!.json()).data

    expect(vms.some((v: any) => !v.template)).toBe(true)
  })
})
