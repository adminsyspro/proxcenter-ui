import type { CephInventory } from './types'

/*
   If a site goes, do its HA guests fit in the memory left on the other sites? Pure model of the answer. Each guest
   must fit on one node, next to those already placed, and follow the HA rules: a guest that a strict rule ties to
   nodes, those kept together, those kept apart. Proxmox VE picks the nodes by itself: "fits" says that a way to
   place them all exists, not that it will be the one taken.
*/

type Ha = NonNullable<CephInventory['ha']>
type HaGuest = Ha['guests'][number]

export interface SiteLoss {
  site: string
  /** Guests to start again on the other sites. */
  guests: number
  /** Their configured memory, and what is free on the nodes of the other sites. */
  need: number
  free: number
  /** Guests left without a node. */
  unplaced: { label: string; mem: number }[]
  /** Those a rule leaves without a node, whatever the memory. */
  blocked: string[]
}

export interface HaMemory {
  /** `none`: no guest is managed by HA. `unknown`: the guests or the rules could not be read. */
  state: 'ok' | 'fail' | 'none' | 'unknown'
  losses: SiteLoss[]
  /** The loss that leaves the most behind, when one does. */
  worst: SiteLoss | null
  /** Running guests that HA does not manage. */
  unmanaged: number
  /** Nodes in none of the sites (the tie-breaker): their memory is not counted. */
  outside: string[]
}

export const missingMemory = (l: SiteLoss) => Math.max(0, l.need - l.free)

/** Guests that go to one node: alone, or kept together by a rule. */
interface Unit {
  guests: HaGuest[]
  mem: number
  /** The nodes that may take it, null for any. */
  on: Set<string> | null
}

const common = (a: Set<string> | null, b: Set<string> | null) => (a && b ? new Set([...a].filter(n => b.has(n))) : (a ?? b))

/** The lost guests as units. One that follows a guest still running elsewhere can only go to its node. */
function unitsOf(lost: HaGuest[], staying: HaGuest[], together: string[][]): Unit[] {
  const units = new Map<string, Unit>(lost.map(g => [g.id, { guests: [g], mem: g.mem, on: g.on ? new Set(g.on) : null }]))

  for (const ids of together) {
    const [first, ...others] = [...new Set(ids.map(id => units.get(id)).filter((u): u is Unit => u !== undefined))]

    if (!first) continue

    const anchors = staying.filter(g => ids.includes(g.id)).map(g => g.node)
    const unit = others.reduce((a, b) => ({ guests: [...a.guests, ...b.guests], mem: a.mem + b.mem, on: common(a.on, b.on) }), first)
    const merged = { ...unit, on: common(unit.on, anchors.length > 0 ? new Set(anchors) : null) }

    for (const g of merged.guests) units.set(g.id, merged)
  }

  return [...new Set(units.values())].sort((a, b) => b.mem - a.mem)
}

/** Places the largest first, each on the fullest node that takes it (`tight`) or on the emptiest. Returns what is left. */
function leftOver(units: Unit[], nodes: Ha['nodes'], staying: HaGuest[], apart: string[][], tight: boolean): HaGuest[] {
  const free = new Map(nodes.map(n => [n.name, n.free]))
  const hosted = new Map(nodes.map(n => [n.name, new Set(staying.filter(g => g.node === n.name).map(g => g.id))]))
  const left: HaGuest[] = []

  for (const unit of units) {
    const enemies = new Set(apart.filter(ids => unit.guests.some(g => ids.includes(g.id))).flat())
    const fitting = nodes
      .map(n => n.name)
      .filter(n => (unit.on?.has(n) ?? true) && (free.get(n) ?? 0) >= unit.mem && ![...(hosted.get(n) ?? [])].some(id => enemies.has(id)))
      .sort((a, b) => ((free.get(a) ?? 0) - (free.get(b) ?? 0)) * (tight ? 1 : -1))
    const node = fitting[0]

    if (node === undefined) {
      left.push(...unit.guests)
      continue
    }

    free.set(node, (free.get(node) ?? 0) - unit.mem)
    for (const g of unit.guests) hosted.get(node)?.add(g.id)
  }

  return left
}

/** `siteOfNode`: the site of a node, null when it is in none of `sites`. */
export function haMemory(ha: CephInventory['ha'], sites: string[], siteOfNode: (node: string) => string | null): HaMemory {
  if (!ha) return { state: 'unknown', losses: [], worst: null, unmanaged: 0, outside: [] }

  const place = new Map([...ha.nodes.map(n => n.name), ...ha.guests.map(g => g.node)].map(n => [n, siteOfNode(n)]))
  const inSites = ha.nodes.filter(n => sites.includes(place.get(n.name) ?? ''))
  const losses = sites.map((site): SiteLoss => {
    const lost = ha.guests.filter(g => place.get(g.node) === site)
    const staying = ha.guests.filter(g => place.get(g.node) !== site)
    const nodes = inSites.filter(n => place.get(n.name) !== site)
    const units = unitsOf(lost, staying, ha.together)
    const tries = [true, false].map(tight => leftOver(units, nodes, staying, ha.apart, tight))
    const left = tries[0].length <= tries[1].length ? tries[0] : tries[1]
    const blocked = left.length > 0 ? leftOver(units, nodes.map(n => ({ ...n, free: Infinity })), staying, ha.apart, true) : []

    return {
      site,
      guests: lost.length,
      need: lost.reduce((n, g) => n + g.mem, 0),
      free: nodes.reduce((n, x) => n + x.free, 0),
      unplaced: left.map(g => ({ label: g.label, mem: g.mem })),
      blocked: blocked.map(g => g.label),
    }
  })
  const worst = losses.filter(l => l.unplaced.length > 0).sort((a, b) => missingMemory(b) - missingMemory(a) || b.unplaced.length - a.unplaced.length)[0] ?? null
  const base = { losses, worst, unmanaged: ha.unmanaged, outside: ha.nodes.filter(n => !inSites.includes(n)).map(n => n.name) }

  if (worst) return { ...base, state: 'fail' }

  return { ...base, state: ha.guests.length === 0 ? 'none' : 'ok' }
}
