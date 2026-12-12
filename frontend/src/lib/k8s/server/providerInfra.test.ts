import { describe, expect, it } from 'vitest'
import { infraBlockList, isSingleLabelHost } from './providerInfra'

describe('infraBlockList', () => {
  const interfaces = {
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
    eth0: [
      { address: '172.18.0.4', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '172.18.0.4/16' },
      { address: 'fd00::4', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '', internal: false, cidr: 'fd00::4/64', scopeid: 0 },
    ],
  } as any

  it('blocks the networks ProxCenter itself sits on and the hosts of its connections', () => {
    const blocked = infraBlockList(interfaces, ['10.42.0.101', '10.42.0.201'])
    expect(blocked('172.18.0.2')).toBe(true) // orchestrator, postgres: same Docker network
    expect(blocked('172.18.255.1')).toBe(true)
    expect(blocked('fd00::1')).toBe(true)
    expect(blocked('10.42.0.101')).toBe(true) // a Proxmox host
    expect(blocked('10.42.0.201')).toBe(true) // a PBS
  })

  it('lets a tenant reach its own addresses elsewhere', () => {
    const blocked = infraBlockList(interfaces, ['10.42.0.101'])
    expect(blocked('10.42.0.150')).toBe(false)
    expect(blocked('192.168.10.5')).toBe(false)
    expect(blocked('172.19.0.2')).toBe(false)
    expect(blocked('203.0.113.7')).toBe(false)
    expect(blocked('not-an-ip')).toBe(false)
  })
})

describe('isSingleLabelHost', () => {
  it('names an internal service (orchestrator, postgres) but not a domain or an address', () => {
    for (const e of ['orchestrator:8080', 'postgres', 'minio:9000']) expect(isSingleLabelHost(e), e).toBe(true)
    for (const e of ['s3.amazonaws.com', 'minio.lab.local:9000', '10.0.0.5:9000', '[fd00::1]:9000', 'fd00::1']) expect(isSingleLabelHost(e), e).toBe(false)
  })
})
