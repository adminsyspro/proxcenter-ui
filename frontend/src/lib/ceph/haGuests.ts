import { parseRuleResources } from '@/lib/proxmox/haAffinity'
import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { filterVmsByPermission, getRBACContext, PERMISSIONS } from '@/lib/rbac'

import { ruleNodes, type NodeAffinityRule } from './tieBreaker'
import type { CephInventory } from './types'

/*
   What HA would have to start again if a site went: its running guests with their configured memory, the rules that
   say where they may go, and the memory free on each node. Two reads, only for a cluster spread over sites.
*/

export interface GuestRow { id?: string; type?: string; vmid?: number | string; name?: string; node?: string; status?: string; template?: number | boolean; maxmem?: number; hastate?: string; tags?: string; pool?: string }
interface NodeRow { node?: unknown; status?: unknown; mem?: unknown; maxmem?: unknown }

/** States in which HA leaves the guest where it is when its node goes. */
const LEFT_ALONE = new Set(['ignored', 'stopped', 'request_stop', 'disabled', 'error'])

/** The guests by name, or by number for those the user may not see. */
export async function guestNames(connId: string, guests: GuestRow[]): Promise<string[]> {
  const rbac = guests.length > 0 ? await getRBACContext() : null
  const rows = guests.map(g => ({ ...g, connId, vmid: String(g.vmid) }))
  const seen = new Set((rbac ? await filterVmsByPermission(rbac.userId ?? rbac.principal, rows, PERMISSIONS.VM_VIEW, rbac.tenantId) : []).map(g => g.vmid))

  return rows.map(g => (seen.has(g.vmid) && g.name) || g.vmid)
}

/** The nodes strict rules leave to a guest; undefined when none does. */
function allowedNodes(sid: string, rules: NodeAffinityRule[]): string[] | undefined {
  const lists = rules.filter(r => r.type === 'node-affinity' && r.strict && parseRuleResources(r.resources).includes(sid)).map(r => ruleNodes(r))

  return lists.length > 0 ? lists.reduce((a, b) => a.filter(n => b.includes(n))) : undefined
}

/** Null when PVE refuses a read (PVE 8 has no HA rules) or does not give the memory of a node or of a guest, as when its node is down: nothing is then said. */
export async function readHaGuests(connId: string, conn: ProxmoxClientOptions, nodes: NodeRow[]): Promise<CephInventory['ha']> {
  try {
    const [rows, allRules] = await Promise.all([
      pveFetch<GuestRow[]>(conn, '/cluster/resources?type=vm'),
      pveFetch<NodeAffinityRule[]>(conn, '/cluster/ha/rules'),
    ])
    const online = nodes.filter(n => n.status === 'online' && n.node)

    if (!Array.isArray(rows) || !Array.isArray(allRules) || online.some(n => !n.maxmem)) return null

    const guests = rows.filter(g => !g.template && g.node && g.vmid !== undefined)
    const managed = guests.filter(g => g.hastate && !LEFT_ALONE.has(g.hastate))

    if (managed.some(g => !g.maxmem)) return null

    const labels = await guestNames(connId, managed)
    const rules = allRules.filter(r => !r.disable)
    const groups = (affinity: string) => rules.filter(r => r.type === 'resource-affinity' && r.affinity === affinity).map(r => parseRuleResources(r.resources))

    return {
      nodes: online.map(n => ({ name: String(n.node), free: Math.max(0, Number(n.maxmem) - Number(n.mem ?? 0)) })),
      guests: managed.map((g, i) => {
        const id = `${g.type === 'lxc' ? 'ct' : 'vm'}:${g.vmid}`

        return { id, label: labels[i], node: String(g.node), mem: Number(g.maxmem ?? 0), on: allowedNodes(id, rules) }
      }),
      together: groups('positive'),
      apart: groups('negative'),
      unmanaged: guests.filter(g => g.status === 'running' && !managed.includes(g)).length,
    }
  } catch {
    return null
  }
}
