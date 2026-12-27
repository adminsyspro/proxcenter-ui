/**
 * Demo rows of the Proxmox Templates tab: GET /api/v1/vms?templates=1 (roadmap#182).
 *
 * The provider sees the templates of the demo inventory, one container and one template of the DR cluster; a customer
 * tenant sees those of its vDC pool alone, as the route does.
 */

const PROD = { connId: 'demo-pve-cluster-001', connectionName: 'Production Cluster' }
const DR = { connId: 'demo-pve-dr-001', connectionName: 'DR Cluster (GRA)' }
const GiB = 1024 ** 3

interface DemoTemplate {
  vmid: number
  name: string
  node: string
  type?: 'qemu' | 'lxc'
  maxdisk?: number
  ostype?: string
  bios?: string
  pool?: string | null
}

const CONTAINER: DemoTemplate = { vmid: 1011, name: 'tpl-alpine-ct', node: 'pve-node-03', type: 'lxc', maxdisk: 4 * GiB, ostype: 'alpine' }
const DR_TEMPLATE: DemoTemplate = { vmid: 5900, name: 'tpl-debian-13-dr', node: 'pve-dr-01', maxdisk: 32 * GiB }

const VDC_TEMPLATES: Record<string, DemoTemplate[]> = {
  'demo-tenant-acme': [
    { vmid: 1190, name: 'acme-web-gold', node: 'pve-node-01', maxdisk: 32 * GiB, pool: 'vdc-acme-acme-prod' },
    { vmid: 1191, name: 'acme-win2025-gold', node: 'pve-node-02', maxdisk: 64 * GiB, ostype: 'win11', bios: 'ovmf', pool: 'vdc-acme-acme-prod' },
  ],
  'demo-tenant-globex': [{ vmid: 2190, name: 'globex-app-base', node: 'pve-node-04', maxdisk: 48 * GiB, pool: 'vdc-globex-globex-prod' }],
  'demo-tenant-initech': [{ vmid: 3190, name: 'initech-debian-13', node: 'pve-node-05', maxdisk: 32 * GiB, pool: 'vdc-initech-initech-prod' }],
}

function templateRow(guest: DemoTemplate, connection: typeof PROD) {
  const type = guest.type ?? 'qemu'
  const windows = guest.name.includes('win')
  const disk = guest.maxdisk || 32 * GiB
  let bios: string | null = null

  if (type === 'qemu') bios = guest.bios ?? (windows ? 'ovmf' : 'seabios')

  return {
    ...connection,
    id: `${connection.connId}:${type}:${guest.node}:${guest.vmid}`,
    scope: 'cluster', type, node: guest.node, host: guest.node, vmid: String(guest.vmid), name: guest.name,
    status: 'stopped', template: true, tags: [], pool: guest.pool ?? null,
    maxdisk: disk, diskTotal: disk, diskGb: disk / GiB,
    ostype: guest.ostype ?? (windows ? 'win11' : 'l26'), bios,
  }
}

export function demoTemplates(tenantId: string, inventory: (DemoTemplate & { template?: boolean })[]) {
  const rows = tenantId === 'default'
    ? [...inventory.filter(g => g.template).map(g => templateRow(g, PROD)), templateRow(CONTAINER, PROD), templateRow(DR_TEMPLATE, DR)]
    : (VDC_TEMPLATES[tenantId] ?? []).map(g => templateRow(g, PROD))

  return { data: { vms: rows, stats: { total: rows.length, running: 0, stopped: rows.length, paused: 0, templates: rows.length }, partial: false } }
}
