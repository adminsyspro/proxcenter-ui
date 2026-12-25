/**
 * Networks a pool's desktops live in (roadmap#285). A portal dials an address
 * the guest itself reports, so that address only counts inside the networks an
 * admin declared, and what may be declared is bounded: never wider than a /16
 * (IPv4) or a /48 (IPv6); a vDC pool stays inside the subnets of its vDC, any
 * other pool holds no address of the provider's infrastructure (Proxmox nodes,
 * ProxCenter), or of its tenant's own clusters. A tenant's RDP desktops are
 * also held inside the networks the provider allowed it (VdiTenantNetworks).
 */
import { prisma } from "@/lib/db/prisma"
import { canonicalIp, hostAddresses, infrastructureAddresses } from "@/lib/guestFileRestore/guestAddresses"
import { isValidCidr } from "@/lib/net/cidr"
import { extractHostFromUrl } from "@/lib/proxmox/urlUtils"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"

/** An address as its bits ("0" and "1", 32 or 128 of them) and how many of them count. */
type Prefix = { bits: string; length: number }

function addressBits(canonical: string): string {
  return canonical.includes(":")
    ? canonical.split(":").map(g => Number.parseInt(g, 16).toString(2).padStart(16, "0")).join("")
    : canonical.split(".").map(b => Number(b).toString(2).padStart(8, "0")).join("")
}

/** A CIDR, or a bare address as the network of that address alone. An IPv4-mapped IPv6 value is its IPv4 one. */
function parsePrefix(value: string): Prefix | null {
  const text = value.trim()
  const [address, length] = text.split("/")
  if (length !== undefined && !isValidCidr(text)) return null
  const canonical = canonicalIp(address)
  if (!canonical) return null
  const bits = addressBits(canonical)
  if (length === undefined) return { bits, length: bits.length }
  const mapped = bits.length === 32 && address.includes(":")
  // Wider than ::ffff:0:0/96, a mapped prefix is no IPv4 network.
  const own = mapped ? Number(length) - 96 : Number(length)
  return own < 0 ? null : { bits, length: own }
}

/** The network of a CIDR: base address masked, IPv6 compressed. Null when it is not a CIDR. */
export function normalizeNetwork(cidr: string): string | null {
  if (!cidr.includes("/")) return null
  const net = parsePrefix(cidr)
  if (!net) return null
  const base = net.bits.slice(0, net.length).padEnd(net.bits.length, "0")
  if (base.length === 32) {
    return `${base.match(/.{8}/g)!.map(b => Number.parseInt(b, 2)).join(".")}/${net.length}`
  }
  const groups = base.match(/.{16}/g)!.map(g => Number.parseInt(g, 2).toString(16)).join(":")
  // The URL parser writes the RFC 5952 form of an IPv6 address.
  return `${new URL(`http://[${groups}]`).hostname.slice(1, -1)}/${net.length}`
}

/** Is this address, or this whole network, inside `network`? Never across address families. */
export function networkContains(network: string, addressOrNetwork: string): boolean {
  const outer = parsePrefix(network)
  const inner = parsePrefix(addressOrNetwork)
  if (!outer || !inner || outer.bits.length !== inner.bits.length || inner.length < outer.length) return false
  return outer.bits.slice(0, outer.length) === inner.bits.slice(0, outer.length)
}

/** Subnets of each vDC: those of its VNets and, for a stretched network, the subnet its tenant network owns. */
export async function vdcNetworks(vdcIds: string[]): Promise<Map<string, string[]>> {
  const vnets = await prisma.vdcVnet.findMany({
    where: { vdcId: { in: vdcIds } },
    select: {
      vdcId: true,
      subnet: { select: { cidr: true } },
      tenantNetworkMember: { select: { tenantNetwork: { select: { subnet: { select: { cidr: true } } } } } },
    },
    orderBy: { pveName: "asc" },
  })
  const byVdc = new Map(vdcIds.map(id => [id, new Set<string>()]))
  for (const v of vnets) {
    for (const subnet of [v.subnet, v.tenantNetworkMember?.tenantNetwork.subnet]) {
      const network = subnet && normalizeNetwork(subnet.cidr)
      if (network) byVdc.get(v.vdcId)?.add(network)
    }
  }
  return new Map([...byVdc].map(([id, set]) => [id, [...set]]))
}

/** Widest network a pool may declare, in a vDC too: its tenant creates subnets of any width. */
const WIDEST_IPV4 = 16
const WIDEST_IPV6 = 48

const isLoopback = (canonical: string) => canonical.startsWith("127.") || canonical === "0:0:0:0:0:0:0:1"

/** Addresses of a tenant's own connections and of their nodes. */
async function tenantAddresses(tenantId: string): Promise<Set<string>> {
  const connections = await prisma.connection.findMany({ where: { tenantId }, select: { baseUrl: true, hosts: { select: { ip: true, sshAddress: true } } } })
  return hostAddresses(connections.flatMap(c => [extractHostFromUrl(c.baseUrl), ...c.hosts.flatMap(h => [h.ip, h.sshAddress])]).filter((h): h is string => !!h))
}

/** The networks normalised and without doubles, each a CIDR no wider than a pool may declare. */
export function normalizeNetworks(input: string[]): { ok: true; networks: string[] } | { ok: false; code: string } {
  const networks: string[] = []
  for (const cidr of input) {
    const network = normalizeNetwork(cidr)
    if (!network) return { ok: false, code: "network_invalid" }
    if (!networks.includes(network)) networks.push(network)
  }

  if (networks.some(n => Number(n.split("/")[1]) < (n.includes(":") ? WIDEST_IPV6 : WIDEST_IPV4))) {
    return { ok: false, code: "network_too_wide" }
  }
  return { ok: true, networks }
}

/** Where the provider lets this tenant put its desktops; empty when it allowed nothing. */
export async function tenantNetworks(tenantId: string): Promise<string[]> {
  const row = await prisma.vdiTenantNetworks.findUnique({ where: { tenantId } })
  return row?.networks ?? []
}

/** May a desktop of this tenant be dialed at this address? Always for the provider, never without a list. */
export async function tenantAllowsAddress(tenantId: string, address: string): Promise<boolean> {
  if (tenantId === DEFAULT_TENANT_ID) return true
  // A network is no address, even one that sits inside the list.
  if (address.includes("/")) return false
  return (await tenantNetworks(tenantId)).some(n => networkContains(n, address))
}

/**
 * May a pool declare these networks? The refusal is a bare code. Only the
 * provider is answered from the addresses of its infrastructure: a tenant,
 * trying one network after another, would find them. Its pools are
 * compared with the subnets of their vDC, or with its own clusters; the
 * provider's addresses are refused at connection time.
 */
export async function checkPoolNetworks(
  input: { networks: string[]; vdcId: string | null; tenantId: string },
): Promise<{ ok: true; networks: string[] } | { ok: false; code: string }> {
  if (input.networks.length === 0) return { ok: true, networks: [] }
  const normalised = normalizeNetworks(input.networks)
  if (normalised.ok === false) return normalised
  const { networks } = normalised

  if (input.vdcId) {
    const subnets = (await vdcNetworks([input.vdcId])).get(input.vdcId) ?? []
    const inside = networks.every(n => subnets.some(s => networkContains(s, n)))
    return inside ? { ok: true, networks } : { ok: false, code: "network_outside_vdc" }
  }

  let infrastructure: Set<string>
  try {
    infrastructure = input.tenantId === DEFAULT_TENANT_ID ? await infrastructureAddresses([DEFAULT_TENANT_ID]) : await tenantAddresses(input.tenantId)
  } catch (e) {
    console.error(`[vdi] infrastructure addresses unreadable: ${e instanceof Error ? e.message : String(e)}`)
    return { ok: false, code: "inventory_unavailable" }
  }
  if ([...infrastructure].some(a => !isLoopback(a) && networks.some(n => networkContains(n, a)))) {
    return { ok: false, code: "network_contains_infrastructure" }
  }
  return { ok: true, networks }
}
