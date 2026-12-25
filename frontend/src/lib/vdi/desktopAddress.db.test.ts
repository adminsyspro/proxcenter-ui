/**
 * roadmap#285: the address a portal may dial, against the infrastructure
 * addresses really stored in the database, whoever's pool it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'
import { prismaTest } from '@/__tests__/setup/prisma-test'

const pveFetch = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch }))

const { _impl: infra } = await import('@/lib/guestFileRestore/guestAddresses')
infra.localAddresses = () => ['127.0.0.1']
// `pve` is the host name of the provider's connection c1.
infra.resolve = async name => (name === 'pve' ? ['10.42.0.101'] : [])
const { _resetInfrastructure } = await import('./infrastructure')
const { desktopAddress } = await import('./desktopAddress')

const read = (tenantId: string, ...ips: string[]) => {
  pveFetch.mockResolvedValue({ result: [{ name: 'eth0', 'ip-addresses': ips.map(ip => ({ 'ip-address': ip, 'ip-address-type': 'ipv4' })) }] })
  return desktopAddress({ id: 'c1' } as any, 'pve1', 28601, { tenantId, networks: ['10.42.0.0/24'] })
}
const connection = (id: string, tenantId: string, baseUrl: string, hosts: object) =>
  prismaTest.connection.create({ data: { id, tenantId, name: id, type: 'pve', baseUrl, apiTokenEnc: 'x', hosts: { create: hosts } } as any })
const removeRows = async () => {
  await prismaTest.managedHost.deleteMany({ where: { OR: [{ id: { in: ['mh-ssh', 'mh-both'] } }, { connectionId: { in: ['c-evil', 'c-own'] } }] } })
  await prismaTest.connection.deleteMany({ where: { id: { in: ['c-evil', 'c-own'] } } })
}

beforeEach(async () => {
  _resetInfrastructure()
  await resetVdi()
  await removeRows()
  for (const id of ['evil', 'own']) {
    await prismaTest.tenant.upsert({ where: { id }, update: {}, create: { id, name: id, slug: id, operatingModel: 'msp', createdAt: new Date(), updatedAt: new Date() } as any })
  }
})
afterEach(removeRows)

describe('desktopAddress and the stored infrastructure', () => {
  it('refuses the SSH address set for a node, with or without its management address', async () => {
    await prismaTest.managedHost.create({ data: { id: 'mh-ssh', node: 'pve-ssh', sshAddress: '10.42.0.111' } })
    await prismaTest.managedHost.create({ data: { id: 'mh-both', node: 'pve-both', ip: '10.42.0.103', sshAddress: '10.42.0.113' } })
    expect(await read('default', '10.42.0.111', '10.42.0.103', '10.42.0.113')).toEqual({ address: null, refused: ['10.42.0.111', '10.42.0.103', '10.42.0.113'] })
  })

  it('does not let a tenant refuse the desktops of the others by registering their address as its own Proxmox', async () => {
    // The row of a node may say `default` whatever the tenant of its connection.
    await connection('c-evil', 'evil', 'https://10.42.0.230:8006', { tenantId: 'default', node: 'pve1', ip: '10.42.0.231', sshAddress: '10.42.0.232' })
    for (const address of ['10.42.0.230', '10.42.0.231', '10.42.0.232']) {
      for (const tenantId of ['default', 'own']) expect(await read(tenantId, address), `${tenantId} ${address}`).toEqual({ address })
      expect(await read('evil', address)).toEqual({ address: null, refused: [address] })
    }
  })

  it('refuses a tenant its own nodes and those of the provider', async () => {
    await connection('c-own', 'own', 'https://10.42.0.240:8006', { tenantId: 'default', node: 'pve1', ip: '10.42.0.241' })
    expect(await read('own', '10.42.0.101', '10.42.0.240', '10.42.0.241')).toEqual({ address: null, refused: ['10.42.0.101', '10.42.0.240', '10.42.0.241'] })
  })

  it('refuses the address of a provider node to a tenant that has only a vDC', async () => {
    expect(await read('msp', '10.42.0.101')).toEqual({ address: null, refused: ['10.42.0.101'] })
  })
})
