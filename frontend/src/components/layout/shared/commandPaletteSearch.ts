// What the command palette lists and where each row leads, kept out of the
// component so the rules can be unit tested. Matching itself lives in
// commandPaletteMatch.ts.

import { menuEntryAllowed, menuSectionAllowed } from '@/@menu/menuAccess'
import type { MenuAccess } from '@/@menu/menuAccess'
import type { MenuDataItem } from '@/@menu/types'

import { fuzzyMatch, matchGuest, matchNode } from './commandPaletteMatch'
import type { GuestLike, MatchResult, NodeLike } from './commandPaletteMatch'

export interface PalettePage {
  type: 'page'
  label: string
  icon?: string
  href: string
}

export interface PaletteAction {
  type: 'action'
  label: string
  icon: string
  href: string
  permission?: string
  requiredFeature?: string
  superAdminProviderOnly?: boolean
}

/** A guest of GET /api/v1/vms, the fields read here. */
export interface PaletteGuest extends GuestLike {
  vmid: string | number
  type?: string
  node?: string
  status?: string
  template?: boolean
  lock?: string
  connId?: string
  connectionId?: string
  connectionName?: string
  /** Addresses last seen before the guest stopped answering. */
  staleIps?: string[]
}

/** A node of GET /api/v1/inventory, with the connection of its cluster. */
export interface PaletteNode extends NodeLike {
  node: string
  status?: string
  maintenance?: string
  connId: string
  connName?: string
}

/** A PBS server of GET /api/v1/inventory. */
export interface PalettePbs {
  id: string
  name?: string
  status?: string
  version?: string
  stats?: { datastoreCount?: number }
}

/** Set by the search on every row it kept. */
type Hit = Partial<MatchResult>

export type PaletteItem =
  | (PalettePage & Hit & { _type: 'page' })
  | (PaletteGuest & Hit & { _type: 'vm' })
  | (PaletteNode & Hit & { _type: 'node' })
  | (PalettePbs & Hit & { _type: 'pbs' })
  | (PaletteAction & Hit & { _type: 'action' })

export interface PaletteSources {
  pages: PalettePage[]
  vms: PaletteGuest[]
  nodes: PaletteNode[]
  pbsServers: PalettePbs[]
  actions: PaletteAction[]
  isVdcTenant: boolean
}

export interface PaletteResults {
  filteredPages: Array<PalettePage & Hit>
  filteredVms: Array<PaletteGuest & Hit>
  filteredNodes: Array<PaletteNode & Hit>
  filteredPbs: Array<PalettePbs & Hit>
  filteredActions: Array<PaletteAction & Hit>
  /** Every row in display order, for the keyboard navigation. */
  flatResults: PaletteItem[]
}

/**
 * The menu entries, flattened. Same rule as the sidebar (@menu/menuAccess):
 * nothing is listed before the rights, tenant, vDCs and licence are known,
 * then the same gates apply. The infra-scope gate matters: a tag or pool
 * scoped user keeps vm.view, so without it Topology stayed reachable from the
 * palette and bounced straight back to the dashboard (issue #633).
 */
export function buildPalettePages(menu: MenuDataItem[], access: MenuAccess): PalettePage[] {
  const items: PalettePage[] = []

  for (const entry of menu) {
    // Top-level page (no section)
    if (!entry.isSection && entry.href) {
      if (!menuEntryAllowed(entry, access)) continue
      items.push({ type: 'page', label: entry.label, icon: entry.icon, href: entry.href })
      continue
    }

    // Section with children
    if (entry.isSection && entry.children) {
      if (!menuSectionAllowed(entry, access)) continue

      for (const child of entry.children) {
        if (!child.href || !menuEntryAllowed(child, access)) continue
        items.push({ type: 'page', label: child.label, icon: child.icon, href: child.href })
      }
    }
  }

  return items
}

/** The static shortcuts, filtered by RBAC and licence. */
export function buildPaletteActions(tCmd: (key: string) => string, access: MenuAccess, isAdmin: boolean): PaletteAction[] {
  const all: PaletteAction[] = [
    { type: 'action', label: tCmd('goToSettings'), icon: 'ri-settings-3-line', href: '/settings', permission: 'connection.manage' },
    // Same gate as the settings API tab it documents (#827): super admin in
    // the provider tenant. Not license-gated, the reference is documentation.
    { type: 'action', label: tCmd('goToApiReference'), icon: 'ri-book-2-line', href: '/settings/api-reference', superAdminProviderOnly: true },
    { type: 'action', label: tCmd('viewBackups'), icon: 'ri-file-copy-fill', href: '/operations/backups', permission: 'backup.view' },
    // Same gates as their menu entries.
    { type: 'action', label: tCmd('viewEvents'), icon: 'ri-calendar-event-line', href: '/operations/events', permission: 'events.view' },
    { type: 'action', label: tCmd('viewAlerts'), icon: 'ri-notification-3-line', href: '/operations/alerts', requiredFeature: 'alerts' }
  ]

  return all.filter(a => {
    if (!access.ready) return false
    if (a.permission && !access.hasAnyPermission([a.permission])) return false
    if (a.requiredFeature && !access.hasFeature(a.requiredFeature)) return false
    if (a.superAdminProviderOnly && !(isAdmin && access.isProviderTenant)) return false

    return true
  })
}

/** Keeps the rows that match, best first. */
function rank<T>(items: T[], matcher: (item: T) => MatchResult): Array<T & MatchResult> {
  return items
    .map(item => ({ ...item, ...matcher(item) }))
    .filter(item => item.match)
    .sort((a, b) => b.score - a.score)
}

/** Without a query the pages and the actions are listed; infrastructure only shows up in a search. */
export function searchPalette(query: string, sources: PaletteSources): PaletteResults {
  const q = query.trim()

  let fPages: PaletteResults['filteredPages'] = sources.pages
  let fVms: PaletteResults['filteredVms'] = []
  let fNodes: PaletteResults['filteredNodes'] = []
  let fPbs: PaletteResults['filteredPbs'] = []
  let fActions: PaletteResults['filteredActions'] = sources.actions

  if (q) {
    fPages = rank(sources.pages, p => fuzzyMatch(q, p.label))
    fVms = rank(sources.vms, vm => matchGuest(q, vm))
    // A vDC tenant neither chooses nor reads its hosts: none is listed.
    fNodes = rank(sources.isVdcTenant ? [] : sources.nodes, n => matchNode(q, n))
    fPbs = rank(sources.pbsServers, p => fuzzyMatch(q, p.name || ''))
    fActions = rank(sources.actions, a => fuzzyMatch(q, a.label))
  }

  // Cap sections for performance
  fPages = fPages.slice(0, 10)
  fVms = fVms.slice(0, 20)
  fNodes = fNodes.slice(0, 10)
  fPbs = fPbs.slice(0, 5)
  fActions = fActions.slice(0, 10)

  return {
    filteredPages: fPages,
    filteredVms: fVms,
    filteredNodes: fNodes,
    filteredPbs: fPbs,
    filteredActions: fActions,
    flatResults: [
      ...fPages.map(p => ({ ...p, _type: 'page' as const })),
      ...fVms.map(vm => ({ ...vm, _type: 'vm' as const })),
      ...fNodes.map(n => ({ ...n, _type: 'node' as const })),
      ...fPbs.map(p => ({ ...p, _type: 'pbs' as const })),
      ...fActions.map(a => ({ ...a, _type: 'action' as const }))
    ]
  }
}

/** The route a row opens. */
export function paletteItemUrl(item: PaletteItem): string {
  if (item._type === 'vm') {
    const connId = item.connectionId || item.connId || ''
    const node = item.node || ''
    const vmType = item.type === 'vm' ? 'qemu' : (item.type || 'qemu')
    const params = new URLSearchParams({ vmid: String(item.vmid), connId, node, type: vmType })

    return `/infrastructure/inventory?${params.toString()}`
  }

  if (item._type === 'node') {
    const selectId = `${item.connId}:${item.node}`

    return `/infrastructure/inventory?selectType=node&selectId=${encodeURIComponent(selectId)}`
  }

  if (item._type === 'pbs') return `/infrastructure/inventory?selectType=pbs&selectId=${encodeURIComponent(item.id)}`

  return item.href
}
