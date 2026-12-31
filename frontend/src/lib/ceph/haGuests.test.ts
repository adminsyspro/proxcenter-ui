import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn<(...args: any[]) => Promise<any>>() }))
const seen = vi.hoisted(() => ({ hidden: [] as string[] }))

vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { VM_VIEW: 'vm.view' },
  getRBACContext: vi.fn(async () => ({ userId: 'u1', tenantId: 't1' })),
  filterVmsByPermission: vi.fn(async (_u: string, rows: { vmid: string }[]) => rows.filter(r => !seen.hidden.includes(r.vmid))),
}))

import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { readHaGuests } from './haGuests'

const CONN = { baseUrl: 'https://pve1:8006', apiToken: 't' } as ProxmoxClientOptions
const NODES = [{ node: 'pve1', status: 'online', mem: 30, maxmem: 100 }, { node: 'pve2', status: 'online', mem: 120, maxmem: 100 }, { node: 'pve3', status: 'offline' }]
const vm = (vmid: number, over: Record<string, unknown> = {}) => ({ id: `qemu/${vmid}`, type: 'qemu', vmid, name: `web-${vmid}`, node: 'pve1', status: 'running', maxmem: 8, hastate: 'started', ...over })

let guests: unknown
let rules: unknown

beforeEach(() => {
  vi.clearAllMocks()
  seen.hidden = []
  guests = [vm(100)]
  rules = []
  vi.mocked(pveFetch as (...args: any[]) => Promise<any>).mockImplementation(async (_c, path: string) => {
    const answer = path === '/cluster/ha/rules' ? rules : guests

    if (answer instanceof Error) throw answer

    return answer
  })
})

const read = () => readHaGuests('c1', CONN, NODES)

describe('readHaGuests', () => {
  it('lists the guests HA would start again, with the free memory of the online nodes', async () => {
    guests = [vm(100), vm(101, { type: 'lxc', hastate: 'recovery' }), vm(102, { hastate: undefined }), vm(103, { hastate: 'ignored' }), vm(104, { hastate: 'stopped', status: 'stopped' }), vm(900, { template: 1 })]

    expect(await read()).toEqual({
      nodes: [{ name: 'pve1', free: 70 }, { name: 'pve2', free: 0 }],
      guests: [{ id: 'vm:100', label: 'web-100', node: 'pve1', mem: 8, on: undefined }, { id: 'ct:101', label: 'web-101', node: 'pve1', mem: 8, on: undefined }],
      together: [],
      apart: [],
      unmanaged: 2,
    })
    expect(pveFetch).toHaveBeenCalledTimes(2)
  })

  it('reads the rules in force', async () => {
    rules = [
      { rule: 'r1', type: 'node-affinity', strict: 1, nodes: 'pve1:2,pve2', resources: 'vm:100' },
      { rule: 'r2', type: 'node-affinity', strict: 1, nodes: 'pve2,pve3', resources: 'vm:100,vm:7' },
      { rule: 'r3', type: 'node-affinity', nodes: 'pve3', resources: 'vm:100' },
      { rule: 'r4', type: 'node-affinity', strict: 1, disable: 1, nodes: 'pve3', resources: 'vm:100' },
      { rule: 'r5', type: 'resource-affinity', affinity: 'positive', resources: 'vm:100,vm:101' },
      { rule: 'r6', type: 'resource-affinity', affinity: 'negative', resources: 'vm:100,vm:102' },
      { rule: 'r7', type: 'resource-affinity', affinity: 'negative', disable: 1, resources: 'vm:1,vm:2' },
    ]
    const ha = await read()

    expect(ha?.guests[0].on).toEqual(['pve2'])
    expect(ha?.together).toEqual([['vm:100', 'vm:101']])
    expect(ha?.apart).toEqual([['vm:100', 'vm:102']])
  })

  it('names a guest the user may not see by its number', async () => {
    guests = [vm(100), vm(101)]
    seen.hidden = ['101']
    expect((await read())?.guests.map(g => g.label)).toEqual(['web-100', '101'])
  })

  it('says nothing while HA has yet to recover a guest whose node is down', async () => {
    guests = [vm(100), vm(101, { status: 'unknown', hastate: 'fence', maxmem: undefined, name: undefined })]
    expect(await read()).toBeNull()
  })

  it('says nothing when a read is refused, or a node gives no memory', async () => {
    rules = new Error('501 not implemented')
    expect(await read()).toBeNull()
    rules = null
    expect(await read()).toBeNull()
    rules = []
    expect(await readHaGuests('c1', CONN, [{ node: 'pve1', status: 'online' }])).toBeNull()
  })
})
