import { parseRuleResources, type HaRule } from '@/lib/proxmox/haAffinity'

/*
   Can the tie-breaker of a stretch cluster end up running guests? Its loss must cost a vote and
   nothing else, so the Proxmox VE guide keeps guests away from it: no storage for them on that
   node, and a strict node affinity rule that covers every HA resource without it.
*/

export type StorageRow = { storage?: string; content?: string; nodes?: string; disable?: number | boolean }
export type NodeAffinityRule = HaRule & { nodes?: string; strict?: number | boolean }

const listed = (v: unknown) => (typeof v === 'string' ? v.split(',').map(s => s.trim()).filter(Boolean) : [])

/** The storages that can hold the disk of a guest on a node. */
export function guestStoragesOn(node: string, storages: StorageRow[]): string[] {
  return storages
    .filter(s => !s.disable && listed(s.content).some(c => c === 'images' || c === 'rootdir'))
    .filter(s => listed(s.nodes).length === 0 || listed(s.nodes).includes(node))
    .map(s => String(s.storage))
}

/** The nodes of a rule. They come with a priority: "pve1:2,pve2". */
export const ruleNodes = (r: NodeAffinityRule) => listed(r.nodes).map(n => n.split(':')[0])

/** The HA resources no strict rule keeps away from a node. */
export function resourcesAllowedOn(node: string, resources: { sid?: string }[], rules: NodeAffinityRule[]): string[] {
  const kept = new Set(
    rules
      .filter(r => r.type === 'node-affinity' && r.strict && !r.disable && !ruleNodes(r).includes(node))
      .flatMap(r => parseRuleResources(r.resources)),
  )

  return resources.map(r => String(r.sid)).filter(sid => !kept.has(sid))
}

/** The links Corosync has on every node: the node with the fewest decides. Null when PVE gave no address. */
export function corosyncLinks(members: unknown): number | null {
  if (!Array.isArray(members) || members.length === 0) return null

  const fewest = Math.min(...members.map(m => Object.keys(m ?? {}).filter(k => /^ring\d+_addr$/.test(k) && m[k]).length))

  return fewest > 0 ? fewest : null
}

const IP = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:.]+)$/i

/** The address of each node on the first link of Corosync, names left out: they are not resolved here. */
export function corosyncAddresses(members: unknown): Map<string, string> {
  const out = new Map<string, string>()

  for (const m of Array.isArray(members) ? members : []) {
    const node = m?.name ?? m?.node

    if (typeof node === 'string' && typeof m?.ring0_addr === 'string' && IP.test(m.ring0_addr)) out.set(node, m.ring0_addr)
  }

  return out
}
