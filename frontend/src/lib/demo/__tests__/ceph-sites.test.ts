import { describe, expect, it } from 'vitest'

import { declaredSites, sitesChosen, stretchReadiness, type StretchReading } from '@/lib/ceph/stretchReadiness'
import { siteLayout, siteTolerance, type CrushMap } from '@/lib/ceph/siteTolerance'
import type { CephInventory } from '@/lib/ceph/types'

import { EXTRA_MOCKS } from '../demo-api'

const PROD = 'demo-pve-cluster-001'
const DR = 'demo-pve-dr-001'
const read = <T>(conn: string, path: string) => (EXTRA_MOCKS[`GET:/api/v1/connections/${conn}/ceph${path}`] as { data: T }).data
const cluster = (conn: string) => ({ inv: read<CephInventory>(conn, ''), crush: read<CrushMap>(conn, '/crush'), reading: read<StretchReading>(conn, '/stretch-readiness') })

describe('the sites of the demo', () => {
  it('shows a production cluster over two sites that can lose one', () => {
    const { inv, crush } = cluster(PROD)
    const layout = siteLayout(inv, crush)!

    expect(layout.sites.map(s => s.name)).toEqual(['lyon', 'paris'])
    expect(siteTolerance(inv, 0, crush, layout)).toMatchObject({ level: 'ok', pools: { state: 'ok' }, mons: { state: 'ok' }, corosync: { state: 'ok' }, ha: { state: 'ok', outside: ['pve-witness'] } })
  })

  it('has the same HA guests here as on the HA page', () => {
    const { inv } = cluster(PROD)
    const listed = (EXTRA_MOCKS[`GET:/api/v1/connections/${PROD}/ha`] as { data: { resources: { sid: string }[] } }).data.resources

    expect(inv.ha?.guests.length).toBeGreaterThan(0)
    expect(listed.map(r => r.sid)).toEqual(inv.ha?.guests.map(g => g.id))
  })

  it('places its nodes by itself, and only advises against its hard disks', () => {
    const { inv, crush, reading } = cluster(PROD)
    const sites = declaredSites(inv, crush)
    const r = stretchReadiness(inv, crush, sites, reading, 0.85)

    expect(Object.values(sites).filter(p => p === null)).toEqual([])
    expect(r.level).toBe('warnings')
    expect([...r.required, ...r.before, ...r.recommended, ...r.steps].filter(c => c.state !== 'ok').map(c => c.id)).toEqual(['flash'])
  })

  it('shows a DR cluster without a site, which is not ready', () => {
    const { inv, crush, reading } = cluster(DR)

    expect(siteLayout(inv, crush)).toBeNull()
    expect(sitesChosen(declaredSites(inv, crush))).toBe(false)
    expect(stretchReadiness(inv, crush, { 'pve-dr-01': 'a', 'pve-dr-02': 'a', 'pve-dr-03': 'b', 'pve-dr-04': 'tie' }, reading, 0.85).level).toBe('notReady')
  })
})
