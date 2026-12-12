// The datastores and networks a cluster spread over several Proxmox hosts can
// use: those every chosen host offers, by name. Pure, over what the wizard
// reads for each host (its storage list and its network choices).

import { supportsVmDisks } from '@/lib/proxmox/storage'

import { commonByKey } from './placement'
import { isLocalSnippetStorage } from './snippetStoragePick'

export interface HostStorage {
  storage: string
  content?: string
  type: string
  enabled?: number
  shared?: number
  total?: number
  used?: number
  avail?: number
}

/** One entry of /connections/:id/network-choices. */
export interface NetworkChoice {
  name: string
  kind?: string
  type?: string
  displayName?: string | null
  /** The host's address on the bridge. */
  cidr?: string
  comments?: string
  /** Neither port nor host address: its guests reach nothing off the host. */
  isolated?: boolean
}

export interface BridgeChoice {
  iface: string
  type: string
  displayName?: string | null
  /** The network of the first host's address on it (10.42.0.0/24). */
  network?: string
  comments?: string
  /** Isolated on at least one of the hosts. */
  isolated: boolean
}

/** What the wizard read for one host. */
export interface HostReading {
  storages: HostStorage[]
  choices: NetworkChoice[]
}

export interface HostChoices {
  imageDatastores: HostStorage[]
  vmDatastores: HostStorage[]
  snippetDatastores: HostStorage[]
  bridges: BridgeChoice[]
}

const hasContent = (s: HostStorage, c: string) => (s.content ?? '').split(',').map(x => x.trim()).includes(c)

// Every module downloads its image with the Proxmox "import" content type; a
// datastore that only takes ISO files would refuse it.
const takesImages = (s: HostStorage) => s.enabled !== 0 && hasContent(s, 'import')
const takesVmDisks = (s: HostStorage) => supportsVmDisks(s.type) && s.enabled !== 0 && (hasContent(s, 'images') || hasContent(s, 'rootdir'))

/** The network an IPv4 address with its prefix sits in; anything else as given. */
export function cidrNetwork(cidr: string | undefined): string | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr ?? '')
  if (!m) return cidr
  const prefix = Number(m[5])
  if (prefix > 32) return cidr
  const ip = m.slice(1, 5).reduce((acc, o) => acc * 256 + Number(o), 0)
  const size = 2 ** (32 - prefix)
  const net = Math.floor(ip / size) * size
  return `${[24, 16, 8, 0].map(shift => Math.floor(net / 2 ** shift) % 256).join('.')}/${prefix}`
}

function toBridge(c: NetworkChoice): BridgeChoice {
  const network = cidrNetwork(c.cidr)
  return {
    iface: c.name,
    type: c.kind === 'vnet' || c.kind === 'shared' ? c.kind : (c.type || 'bridge'),
    displayName: c.displayName ?? null,
    ...(network ? { network } : {}),
    ...(c.comments ? { comments: c.comments } : {}),
    isolated: c.isolated === true,
  }
}

/**
 * The bridges every host offers, as the first host describes them, isolated
 * when they are on any host, and the isolated ones last.
 */
function combineBridges(readings: HostReading[]): BridgeChoice[] {
  const isolatedSomewhere = new Set(readings.flatMap(r => r.choices.filter(c => c.isolated === true).map(c => c.name)))
  const common = commonByKey(readings.map(r => r.choices.map(toBridge)), b => b.iface)
    .map(b => ({ ...b, isolated: isolatedSomewhere.has(b.iface) }))
  return [...common.filter(b => !b.isolated), ...common.filter(b => b.isolated)]
}

/**
 * The image, VM and snippet datastores and the bridges present on every host
 * read, each described as the first host describes it. The cloud-init
 * snippets (join tokens included) only go on a node-local storage: on a shared
 * one any machine that mounts it could read the tokens.
 */
export function combineHostChoices(readings: HostReading[]): HostChoices {
  const byStorage = (filter: (s: HostStorage) => boolean) =>
    commonByKey(readings.map(r => r.storages.filter(filter)), s => s.storage)
  return {
    imageDatastores: byStorage(takesImages),
    vmDatastores: byStorage(takesVmDisks),
    snippetDatastores: byStorage(isLocalSnippetStorage),
    bridges: combineBridges(readings),
  }
}

/** What a cluster needs on a host to place one more VM there. */
export interface ClusterNeeds {
  imageDatastore?: string
  vmDatastore?: string
  bridge?: string
  /** Absent for Talos, which has no cloud-init snippet. */
  snippetDatastore?: string
}

/** Whether a host offers the cluster's image, VM and snippet datastores and its bridge. */
export function hostFits(reading: HostReading, need: ClusterNeeds): boolean {
  const c = combineHostChoices([reading])
  const has = (list: { storage: string }[], name?: string) => !name || list.some(s => s.storage === name)
  return (
    has(c.imageDatastores, need.imageDatastore) &&
    has(c.vmDatastores, need.vmDatastore) &&
    has(c.snippetDatastores, need.snippetDatastore) &&
    (!need.bridge || c.bridges.some(b => b.iface === need.bridge))
  )
}

/**
 * The bridge to keep once the hosts change: the one chosen while every host
 * still offers it, else the only bridge that leaves the hosts, else none (the
 * operator picks). An isolated bridge is never picked for them.
 */
export function pickBridge(current: string, bridges: Pick<BridgeChoice, 'iface' | 'isolated'>[]): string {
  if (current && bridges.some(b => b.iface === current)) return current
  const open = bridges.filter(b => !b.isolated)
  return open.length === 1 ? open[0].iface : ''
}
