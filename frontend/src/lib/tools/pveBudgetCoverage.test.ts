/**
 * Every Proxmox read of a tool is reserved on the budget first. An MCP client
 * is only held back by what the tools declare (roadmap#284), so a read added
 * to a tool without its reservation would escape the bound in silence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ reads: [] as string[], reserved: 0, orchestrator: 0 }))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: async (_conn: unknown, path: string) => {
    // Reserved before it leaves, not after.
    h.reads.push(path)
    if (h.reads.length > h.reserved) throw new Error(`read without a reservation: ${path}`)
    if (path.endsWith('/ceph/status')) return { health: { status: 'HEALTH_OK' }, pgmap: {} }
    if (path.includes('/agent/')) return { result: [] }
    if (/\/(config|subscription|status)$/.test(path)) return {}

    return []
  },
}))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/orchestrator/client', () => ({
  orchestratorFetch: async () => {
    h.orchestrator++

    return { vulnerabilities: [] }
  },
  orchestratorPath: (s: TemplateStringsArray, ...v: unknown[]) => String.raw(s, ...v),
}))
vi.mock('@/lib/rbac', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/rbac')>()),
  checkPermission: async () => null,
}))
vi.mock('@/lib/auth/requireEnterprise', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth/requireEnterprise')>()),
  hasServerFeature: async () => true,
}))
vi.mock('@/lib/storage/storageVisibility', () => ({
  resolveStorageCaller: async () => ({ allowed: true, denied: null, perimeter: null, infraScope: null, partial: false }),
  storageVisibilityFilter: async () => () => true,
}))
vi.mock('@/lib/db/settings', () => ({ getSetting: async () => null }))

import { TOOL_CATALOG } from './catalog'
import { invokeTool } from './invoke'
import { clearPveReads } from './pveReads'
import type { ToolContext } from './types'

const scans = vi.fn()
const charged = vi.fn()

const context = (): ToolContext => ({
  snapshot: {
    clusters: [{ id: 'c1', name: 'PVE', nodeCount: 1, guestCount: 1, cephHealth: 'HEALTH_OK' }],
    nodes: [{ connId: 'c1', cluster: 'PVE', name: 'pve1', status: 'online', cpuPct: 1, memPct: 1, memUsedGb: 1, memTotalGb: 8 }],
    guests: [{ connId: 'c1', cluster: 'PVE', vmid: '100', name: 'db-01', type: 'VM', kind: 'qemu', status: 'running', node: 'pve1', cpuPct: 1, memPct: 1, memUsedGb: 1, memTotalGb: 2, template: false }],
    summary: { totalGuests: 1, runningGuests: 1, stoppedGuests: 0, totalNodes: 1, onlineNodes: 1 },
    cached: false,
    restricted: true,
  },
  tenantId: 't',
  locale: 'en',
  cephVisible: true,
  usage: { historyLookups: 0 },
  pveBudget: {
    reserve: (_connId, reads) => {
      h.reserved += reads
    },
    charge: charged,
    reserveScan: scans,
  },
})

/** Tools that read Proxmox themselves, an argument set that makes them do it, and the reads expected. */
const READERS: Record<string, { args: Record<string, unknown>; reads: number }> = {
  get_guest_hardware: { args: { guest: 'db-01' }, reads: 2 },
  get_node_hardware: { args: { node: 'pve1' }, reads: 3 },
  rank_storage: { args: { metric: 'free' }, reads: 2 },
  get_backup_coverage: { args: {}, reads: 1 },
  get_ha_status: { args: {}, reads: 1 },
  get_ceph_status: { args: {}, reads: 8 },
  list_ceph_osds: { args: {}, reads: 8 },
  get_host_maintenance: { args: {}, reads: 3 },
  get_metrics_history: { args: { guest: 'db-01', metric: 'cpu' }, reads: 1 },
}

beforeEach(() => {
  clearPveReads()
  h.reads = []
  h.reserved = 0
  h.orchestrator = 0
  scans.mockReset()
})

/** Tools that never read Proxmox, or are held back another way. */
const OTHERS: Record<string, string> = {
  list_hosts: 'inventory', list_guests: 'inventory', rank_guest_hardware: 'inventory', get_capacity: 'inventory', simulate_migration: 'inventory',
  list_alerts: 'database', list_tasks: 'database', list_migrations: 'database', get_vdc_quotas: 'database', get_health_trend: 'database',
  list_changes: 'orchestrator', get_drs_status: 'orchestrator', get_site_recovery_status: 'orchestrator',
  forecast_capacity: 'same reads as rank_storage and get_metrics_history',
  get_gpus: 'charged afterwards, see gpus.test.ts',
  get_cve_exposure: 'one scan per interval, below',
}

describe('budget of the Proxmox reads', () => {
  it('decides on every tool of the catalog', () => {
    expect([...Object.keys(READERS), ...Object.keys(OTHERS)].sort()).toEqual(TOOL_CATALOG.map(t => t.name).sort())
  })

  it.each(Object.entries(READERS))('%s reserves every read it makes, before making it', async (name, { args, reads }) => {
    const tool = TOOL_CATALOG.find(t => t.name === name)!
    const outcome = await invokeTool(tool, args, context())

    expect(outcome).toMatchObject({ ok: true })
    expect(h.reads).toHaveLength(reads)
    expect(h.reserved).toBe(reads)
  })

  it('get_cve_exposure reserves its scan', async () => {
    await invokeTool(TOOL_CATALOG.find(t => t.name === 'get_cve_exposure')!, {}, context())

    expect(h.orchestrator).toBe(1)
    expect(scans).toHaveBeenCalledTimes(1)
  })
})
