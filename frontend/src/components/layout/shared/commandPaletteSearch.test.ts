import { describe, expect, it } from 'vitest'

import type { MenuAccess } from '@/@menu/menuAccess'
import type { MenuDataItem } from '@/@menu/types'

import { buildPaletteActions, buildPalettePages, paletteItemUrl, searchPalette } from './commandPaletteSearch'
import type { PaletteSources } from './commandPaletteSearch'

const access = (over: Partial<MenuAccess> = {}): MenuAccess => ({
  ready: true,
  hasAnyPermission: () => true,
  hasGlobalPermission: () => true,
  hasFeature: () => true,
  hasVdc: false,
  isProviderTenant: true,
  isVdcTenant: false,
  infraScoped: true,
  ...over
})

const menu: MenuDataItem[] = [
  { label: 'Dashboard', icon: 'ri-dashboard-line', href: '/home' },
  {
    label: 'Operations',
    isSection: true,
    permissions: ['events.view'],
    children: [
      { label: 'Events', icon: 'ri-calendar', href: '/operations/events', permissions: ['events.view'] },
      { label: 'Alerts', href: '/operations/alerts', requiredFeature: 'alerts' }
    ]
  }
]

const t = (key: string) => key
const sources = (over: Partial<PaletteSources> = {}): PaletteSources => ({
  pages: buildPalettePages(menu, access()),
  vms: [
    { vmid: 101, name: 'web-01', node: 'pve1', type: 'qemu', connId: 'c1', ips: ['10.0.0.5'] },
    { vmid: 102, name: 'db-01', node: 'pve2', type: 'lxc', connId: 'c1' }
  ],
  nodes: [{ node: 'pve1', connId: 'c1', connName: 'PROD', ip: '10.0.0.1' }],
  pbsServers: [{ id: 'pbs1', name: 'backup-store' }, { id: 'pbs2' }],
  actions: buildPaletteActions(t, access(), true),
  isVdcTenant: false,
  ...over
})

describe('palette pages', () => {
  it('lists the top-level pages and the children of the sections', () => {
    expect(buildPalettePages(menu, access()).map(p => p.href)).toEqual(['/home', '/operations/events', '/operations/alerts'])
  })

  it('drops a whole section, or one entry, the user may not open', () => {
    expect(buildPalettePages(menu, access({ hasAnyPermission: () => false })).map(p => p.href)).toEqual(['/home'])
    expect(buildPalettePages(menu, access({ hasFeature: () => false })).map(p => p.href)).toEqual(['/home', '/operations/events'])
  })

  it('lists nothing before the rights are known', () => {
    expect(buildPalettePages(menu, access({ ready: false }))).toEqual([])
  })
})

describe('palette actions', () => {
  const hrefs = (a: MenuAccess, isAdmin: boolean) => buildPaletteActions(t, a, isAdmin).map(x => x.href)

  it('offers the API reference to a super admin of the provider only', () => {
    expect(hrefs(access(), true)).toContain('/settings/api-reference')
    expect(hrefs(access(), false)).not.toContain('/settings/api-reference')
    expect(hrefs(access({ isProviderTenant: false }), true)).not.toContain('/settings/api-reference')
  })

  it('follows the permissions and the licence, and waits for them', () => {
    expect(hrefs(access({ hasAnyPermission: p => !!p?.includes('backup.view') }), false)).toEqual(['/operations/backups', '/operations/alerts'])
    expect(hrefs(access({ hasFeature: () => false }), false)).not.toContain('/operations/alerts')
    expect(hrefs(access({ ready: false }), true)).toEqual([])
  })
})

describe('palette search', () => {
  it('lists pages and actions only, without a query', () => {
    const r = searchPalette('  ', sources())

    expect(r.filteredPages).toHaveLength(3)
    expect(r.filteredActions).toHaveLength(5)
    expect([...r.filteredVms, ...r.filteredNodes, ...r.filteredPbs]).toEqual([])
    expect(r.flatResults.map(x => x._type)).toEqual(['page', 'page', 'page', 'action', 'action', 'action', 'action', 'action'])
  })

  it('finds a guest by its name and says which field matched', () => {
    const r = searchPalette('web-01', sources())

    expect(r.filteredVms).toHaveLength(1)
    expect(r.filteredVms[0]).toMatchObject({ vmid: 101, via: 'name' })
    expect(r.flatResults[0]).toMatchObject({ _type: 'vm', vmid: 101 })
  })

  it('ranks the best match first', () => {
    const vms = [{ vmid: 1, name: 'my-web' }, { vmid: 2, name: 'web' }]

    expect(searchPalette('web', sources({ vms })).filteredVms.map(v => v.vmid)).toEqual([2, 1])
  })

  it('lists the nodes, except to a vDC tenant', () => {
    expect(searchPalette('pve1', sources()).filteredNodes).toHaveLength(1)
    expect(searchPalette('pve1', sources({ isVdcTenant: true })).filteredNodes).toEqual([])
  })

  it('finds a PBS server and survives one without a name', () => {
    expect(searchPalette('backup-store', sources()).filteredPbs.map(p => p.id)).toEqual(['pbs1'])
  })

  it('caps each section', () => {
    const vms = Array.from({ length: 30 }, (_, i) => ({ vmid: i, name: `web-${i}` }))

    expect(searchPalette('web', sources({ vms })).filteredVms).toHaveLength(20)
  })
})

describe('palette routes', () => {
  it('opens a guest in the inventory, a VM by default', () => {
    expect(paletteItemUrl({ _type: 'vm', vmid: 101, node: 'pve1', type: 'lxc', connectionId: 'c9', connId: 'c1' }))
      .toBe('/infrastructure/inventory?vmid=101&connId=c9&node=pve1&type=lxc')
    expect(paletteItemUrl({ _type: 'vm', vmid: 101, type: 'vm' })).toBe('/infrastructure/inventory?vmid=101&connId=&node=&type=qemu')
    expect(paletteItemUrl({ _type: 'vm', vmid: 101, connId: 'c1' })).toBe('/infrastructure/inventory?vmid=101&connId=c1&node=&type=qemu')
  })

  it('opens a node, a PBS server, a page and an action', () => {
    expect(paletteItemUrl({ _type: 'node', node: 'pve1', connId: 'c1' })).toBe('/infrastructure/inventory?selectType=node&selectId=c1%3Apve1')
    expect(paletteItemUrl({ _type: 'pbs', id: 'pbs/1' })).toBe('/infrastructure/inventory?selectType=pbs&selectId=pbs%2F1')
    expect(paletteItemUrl({ _type: 'page', type: 'page', label: 'Home', href: '/home' })).toBe('/home')
    expect(paletteItemUrl({ _type: 'action', type: 'action', label: 'Settings', icon: 'x', href: '/settings' })).toBe('/settings')
  })
})
