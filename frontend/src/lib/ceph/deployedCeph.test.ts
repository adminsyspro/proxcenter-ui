import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn<(...args: any[]) => Promise<any>>() }))
vi.mock('@/lib/rbac', () => ({ checkPermission: vi.fn(async () => null), PERMISSIONS: { STORAGE_ADMIN: 'storage.admin' } }))

import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { isCephDeployed } from './deployedCeph'

const pve = vi.mocked(pveFetch as (...args: any[]) => Promise<any>)
const NO_PACKAGES = new Error('PVE 500 /nodes/x/ceph/status: binary not installed: /usr/bin/ceph-mon')
const NOT_INITIALIZED = new Error("pveceph configuration not initialized - missing '/etc/pve/ceph.conf'")
const NO_ANSWER = new Error('PVE 500 /nodes/pve1/ceph/status: rados_connect failed - No such file or directory')

const CONN = { baseUrl: 'https://pve1:8006', apiToken: 't' } as ProxmoxClientOptions

let status: Record<string, unknown>
let conf: unknown

beforeEach(() => {
  vi.clearAllMocks()
  status = { pve1: NOT_INITIALIZED, pve2: NOT_INITIALIZED }
  conf = new Error('unexpected read')
  pve.mockImplementation(async (_conn, path: string) => {
    if (path === '/cluster/status') return ['pve1', 'pve2'].map(name => ({ type: 'node', name, online: 1 }))
    if (path.startsWith('/cluster/ceph/metadata')) return { node: { pve2: {} } }
    const [, , node, , ...rest] = path.split('/')
    const answer = rest.join('/') === 'status' ? status[node] : conf
    if (answer instanceof Error) throw answer
    return answer
  })
})

describe('isCephDeployed', () => {
  it('is false without the packages, or before the initialization', async () => {
    expect(await isCephDeployed(CONN, 'pve1')).toBe(false)
    status = { pve1: NO_PACKAGES, pve2: NO_PACKAGES }
    expect(await isCephDeployed(CONN, 'pve1')).toBe(false)
  })

  it('is true when Ceph answers, on the node or on another one of the cluster', async () => {
    status = { pve1: { health: {} } }
    expect(await isCephDeployed(CONN, 'pve1')).toBe(true)
    status = { pve1: NO_PACKAGES, pve2: { health: {} } }
    expect(await isCephDeployed(CONN, 'pve1')).toBe(true)
  })

  it.each([
    ['its address', '[global]\n\tfsid = x\n\tmon_host = 10.0.0.1\n'],
    ['its section', '[global]\n\tfsid = x\n\n[mon.pve1]\n\tpublic_addr = 10.0.0.1\n'],
  ])('is true when Ceph does not answer but ceph.conf has a monitor by %s', async (_by, text) => {
    status = { pve1: NO_ANSWER }
    conf = text
    expect(await isCephDeployed(CONN, 'pve1')).toBe(true)
  })

  it('lets a setup that stopped before its first monitor be run again', async () => {
    status = { pve1: NO_ANSWER }
    conf = '[global]\n\tfsid = x\n\tmon_allow_pool_delete = true\n\tmon_host =\n\tpublic_network = 10.0.0.0/24\n'
    expect(await isCephDeployed(CONN, 'pve1')).toBe(false)
  })

  it('throws when nothing can be read', async () => {
    status = { pve1: new Error('Permission check failed') }
    conf = new Error('Permission check failed')
    await expect(isCephDeployed(CONN, 'pve1')).rejects.toThrow('Permission check failed')
  })
})
