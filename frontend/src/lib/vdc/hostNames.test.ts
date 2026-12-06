import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ tenantId: vi.fn(), infra: vi.fn() }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: (...a: unknown[]) => m.tenantId(...a), DEFAULT_TENANT_ID: 'default' }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: (...a: unknown[]) => m.infra(...a) }))

import { redactHostNames, tenantHostNames } from './hostNames'

describe('redactHostNames', () => {
  const hosts = ['pve1', 'pve1-dr', 'pve2']

  it('replaces a host name wherever Proxmox or ProxCenter wrote it', () => {
    expect(redactHostNames("storage is not available on node 'pve2'. Ask your administrator.", hosts))
      .toBe("storage is not available on node '(host)'. Ask your administrator.")
    expect(redactHostNames('PVE 500 /nodes/pve1-dr/qemu: VM 99033 already exists on node \'pve1-dr\'', hosts))
      .toBe("PVE 500 /nodes/(host)/qemu: VM 99033 already exists on node '(host)'")
    expect(redactHostNames('UPID:pve1:0000A7EE:10C88B29:6B153BBA:vzdump:124:root@pam:', hosts))
      .toBe('UPID:(host):0000A7EE:10C88B29:6B153BBA:vzdump:124:root@pam:')
  })

  it('leaves a longer word that only contains a host name alone', () => {
    expect(redactHostNames('disk pve10-data and mypve1 and pve1.lab stay', hosts)).toBe('disk pve10-data and mypve1 and pve1.lab stay')
  })

  it('is not fooled by a host name full of regex characters, and keeps empty input', () => {
    expect(redactHostNames('on a.b and axb', ['a.b'])).toBe('on (host) and axb')
    expect(redactHostNames('', hosts)).toBe('')
    expect(redactHostNames('nothing here', [])).toBe('nothing here')
    expect(redactHostNames('on pve1', ['', 'pve1'])).toBe('on (host)')
  })
})

describe('tenantHostNames', () => {
  beforeEach(() => { m.tenantId.mockReset(); m.infra.mockReset() })

  it('null for the provider and for an MSP tenant: they read their hosts', async () => {
    m.tenantId.mockResolvedValue('default')
    expect(await tenantHostNames()).toBeNull()
    expect(m.infra).not.toHaveBeenCalled()

    m.tenantId.mockResolvedValue('t-msp')
    m.infra.mockResolvedValue({ kind: 'msp', connectionIds: new Set(['c1']) })
    expect(await tenantHostNames()).toBeNull()
  })

  it('every host of every cluster of a vDC tenant, whatever its vDC context', async () => {
    m.tenantId.mockResolvedValue('t-1')
    m.infra.mockResolvedValue({ kind: 'iaas', vdcScope: { nodesByConnection: new Map([['c1', new Set(['pve1', 'pve2'])], ['c2', new Set(['pve1-dr'])]]) } })

    expect((await tenantHostNames())?.sort()).toEqual(['pve1', 'pve1-dr', 'pve2'])
    expect(m.infra).toHaveBeenCalledWith('t-1', { ignoreVdcContext: true })
  })
})
