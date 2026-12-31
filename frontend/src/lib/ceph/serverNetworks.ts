/*
   The networks the servers of a Ceph cluster share: Ceph's public and cluster networks, the links of
   Corosync, and the interface each node has on them. This is the configuration, not its state: PVE also
   sends `active` for an interface, but its daemon keeps the value it had when it last parsed the
   file (seen on PVE 9.3: a stopped card stays active, one started again stays stopped).
*/

export type NetUse = 'public' | 'cluster' | `corosync${number}`

/** One network, with everything it carries: two uses on the same subnets are one network. */
export interface ClusterNet {
  id: string
  uses: NetUse[]
  /** Empty when only host names are known. */
  cidrs: string[]
}

export interface NodeAddress {
  /** The network of the cluster it is on; null: another one. */
  net: string | null
  address: string
  /** "vmbr0 › bond0 (eno1 + eno2)"; null when no interface of the node holds the address. */
  iface: string | null
}

/** What GET /ceph/networks reads, on demand. */
export interface CephNetworks {
  nets: ClusterNet[]
  /** Null: not read (node down, read refused). */
  nodes: Record<string, NodeAddress[] | null>
  unread: ('ceph' | 'corosync')[]
}

type Iface = Record<string, unknown> & { iface: string }

/** Corosync has at most 8 links. */
const MAX_LINKS = 8
const MAX_DEPTH = 4

const binary = (groups: number[], width: number) => groups.map(g => g.toString(2).padStart(width, '0')).join('')

/** An IPv4 address as 32 bits, written "0101…". */
function v4Bits(ip: string): string | null {
  const parts = ip.split('.')

  return parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) < 256) ? binary(parts.map(Number), 8) : null
}

/** An IPv6 address as 128 bits. */
function v6Bits(ip: string): string | null {
  const [head, tail, more] = ip.split('::')
  const groups = (s: string | undefined) => (s ? s.split(':') : [])
  const [before, after] = [groups(head), groups(tail)]
  const missing = 8 - before.length - after.length

  if (more !== undefined || (tail === undefined ? missing !== 0 : missing < 1)) return null

  const all = [...before, ...new Array<string>(missing).fill('0'), ...after]

  return all.every(g => /^[0-9a-f]{1,4}$/i.test(g)) ? binary(all.map(g => Number.parseInt(g, 16)), 16) : null
}

const chunks = (bits: string, width: number) => Array.from({ length: bits.length / width }, (_, i) => Number.parseInt(bits.slice(i * width, (i + 1) * width), 2))

const v4Text = (bits: string) => chunks(bits, 8).join('.')

// The URL parser writes the shortest form of an address.
const v6Text = (bits: string) => new URL(`http://[${chunks(bits, 16).map(g => g.toString(16)).join(':')}]`).hostname.slice(1, -1)

/** The network an address is in, for a prefix: ("10.0.0.7", 24) is "10.0.0.0/24". Null when it is no address. */
export function networkAt(ip: string, prefix: number): string | null {
  const four = v4Bits(ip)
  const bits = four ?? v6Bits(ip)

  if (bits === null || !Number.isInteger(prefix) || prefix < 0 || prefix > bits.length) return null

  const base = bits.slice(0, prefix).padEnd(bits.length, '0')

  return `${four === null ? v6Text(base) : v4Text(base)}/${prefix}`
}

function networkOf(cidr: string): string | null {
  const [ip, prefix] = cidr.trim().split('/')

  return prefix ? networkAt(ip, Number(prefix)) : null
}

const isIn = (address: string, cidr: string) => networkAt(address, Number(cidr.split('/')[1])) === cidr

const words = (v: unknown) => (typeof v === 'string' ? v.split(/[\s,]+/).filter(w => w && w !== 'none') : [])

/** What an interface stands on: the ports of a bridge, the members of a bond, the device of a VLAN. */
function lowerOf(i: Iface): string[] {
  const listed = ['bridge_ports', 'slaves', 'ovs_ports', 'ovs_bonds', 'vlan-raw-device'].flatMap(k => words(i[k]))

  if (listed.length > 0) return listed

  const parent = /^(.+)\.\d+$/.exec(i.iface)?.[1]

  return parent ? [parent] : []
}

/** An interface and what it stands on, down to the cards. */
function chain(name: string, byName: Map<string, Iface>, depth = 0): string {
  const own = byName.get(name)
  const lower = own && depth < MAX_DEPTH ? lowerOf(own).map(l => chain(l, byName, depth + 1)) : []

  if (lower.length === 0) return name

  return lower.length === 1 ? `${name} › ${lower[0]}` : `${name} (${lower.join(' + ')})`
}

interface Held {
  address: string
  network: string | null
  iface: string
}

function addressesOf(ifaces: unknown): Held[] {
  const list = (Array.isArray(ifaces) ? ifaces : []).filter((i): i is Iface => typeof i?.iface === 'string' && i.iface !== 'lo')
  const byName = new Map(list.map(i => [i.iface, i]))

  return list.flatMap(i => [i.cidr, i.cidr6].flatMap(c => (typeof c === 'string' ? [{ address: c.split('/')[0], network: networkOf(c), iface: chain(i.iface, byName) }] : [])))
}

/** Address of each node on each Corosync link: the entry n is the link n. */
function corosyncLinksOf(members: unknown): Map<string, string>[] {
  const links = Array.from({ length: MAX_LINKS }, () => new Map<string, string>())

  for (const m of Array.isArray(members) ? members : []) {
    const node = m?.name ?? m?.node

    if (typeof node !== 'string') continue
    links.forEach((link, n) => {
      const address = m[`ring${n}_addr`]

      if (typeof address === 'string' && address) link.set(node, address)
    })
  }

  return links
}

const unique = (list: (string | null)[]) => [...new Set(list.filter((v): v is string => v !== null))]

/** One use more: on the network already there that holds all of it, else on a new one. */
function place(nets: ClusterNet[], use: NetUse, isSame: (net: ClusterNet) => boolean, cidrs: () => string[]): ClusterNet {
  const same = nets.find(isSame)

  if (same) {
    same.uses.push(use)

    return same
  }

  const added: ClusterNet = { id: use, uses: [use], cidrs: cidrs() }

  nets.push(added)

  return added
}

/**
 * `cfg`: `ceph/cfg/value` of the two networks, null when not read. `members`: `/cluster/config/nodes`, null when not
 * read. `ifaces`: `/nodes/{node}/network` of each node, null when not read.
 */
export function clusterNetworks(cfg: unknown, members: unknown, ifaces: Record<string, unknown>): CephNetworks {
  const held = new Map(Object.entries(ifaces).map(([node, list]) => [node, Array.isArray(list) ? addressesOf(list) : null]))
  const section = (cfg as { global?: Record<string, unknown> } | null)?.global ?? {}
  const configured = (key: string) => unique(words(section[key]).map(networkOf))
  const publicCidrs = configured('public-network')
  // Ceph uses the public network when no cluster network is set.
  const clusterCidrs = configured('cluster-network')
  const nets: ClusterNet[] = []

  if (publicCidrs.length > 0) {
    const wanted = clusterCidrs.length > 0 ? clusterCidrs : publicCidrs

    place(nets, 'public', () => false, () => publicCidrs)
    place(nets, 'cluster', n => wanted.every(c => n.cidrs.includes(c)), () => wanted)
  }

  const onLink = new Map<string, Map<string, string>>()

  corosyncLinksOf(members).forEach((link, n) => {
    if (link.size === 0) return

    // The configured addresses, not the interfaces: a node that stops must not change the networks.
    const addresses = [...link.values()]
    const subnets = () => unique([...link].map(([node, address]) => held.get(node)?.find(h => h.address === address)?.network ?? null))
    const net = place(nets, `corosync${n}`, known => addresses.every(a => known.cidrs.some(c => isIn(a, c))), () => subnets().sort((a, b) => a.localeCompare(b, undefined, { numeric: true })))

    if (net.id === `corosync${n}`) onLink.set(net.id, link)
  })

  const nodes = [...held].map(([node, list]): [string, NodeAddress[] | null] => {
    if (list === null) return [node, null]

    const taken = new Set<Held>()
    const rows = nets.flatMap((net): NodeAddress[] => {
      const wanted = onLink.get(net.id)?.get(node)
      const found = onLink.has(net.id) ? list.find(h => h.address === wanted) : list.find(h => net.cidrs.some(c => isIn(h.address, c)))

      if (found) {
        taken.add(found)

        return [{ net: net.id, address: found.address, iface: found.iface }]
      }

      return wanted ? [{ net: net.id, address: wanted, iface: null }] : []
    })
    const others = list.filter(h => !taken.has(h)).map(h => ({ net: null, address: h.address, iface: h.iface }))

    return [node, [...rows, ...others]]
  })

  return {
    nets,
    nodes: Object.fromEntries(nodes),
    unread: [...(publicCidrs.length === 0 ? ['ceph' as const] : []), ...(Array.isArray(members) ? [] : ['corosync' as const])],
  }
}
