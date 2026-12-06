import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ tenantId: vi.fn(), infra: vi.fn() }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: (...a: unknown[]) => m.tenantId(...a), DEFAULT_TENANT_ID: 'default' }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: (...a: unknown[]) => m.infra(...a) }))

import { redactHostNames, redactHostNamesDeep, redactHostNamesIn, tenantHostNames, tenantHostNamesOrNull, withoutHostNamesInErrorResponse } from './hostNames'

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

  it('replaces a host name inside an encoded identifier of a request path', () => {
    expect(redactHostNames('PVE 400 /nodes/pve1/tasks/UPID%3Apve1%3A0001%3Aqmstart%3A124%3Aroot%40pam%3A/status: no such task', hosts))
      .toBe('PVE 400 /nodes/(host)/tasks/UPID%3A(host)%3A0001%3Aqmstart%3A124%3Aroot%40pam%3A/status: no such task')
    expect(redactHostNames('volume local%2Fpve2 and BAD%3Apve10', hosts)).toBe('volume local%2F(host) and BAD%3Apve10')
  })

  it('keeps the case: a host named pve does not eat the "PVE" that opens every Proxmox error', () => {
    expect(redactHostNames('PVE 500 /nodes/pve/qemu: failed on pve', ['pve'])).toBe('PVE 500 /nodes/(host)/qemu: failed on (host)')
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

  it('leaves the text whole when there is nothing to hide from the caller', () => {
    expect(redactHostNames('on pve1', null)).toBe('on pve1')
  })
})

describe('redactHostNamesIn', () => {
  it('clears the named text fields of a row and leaves the others, identifiers included', () => {
    const row = { upid: 'UPID:pve1:00:00:00:qmstart:124:root@pam:', node: 'pve1', status: "can't lock on pve1", message: null, n: 3 }

    expect(redactHostNamesIn(row, ['status', 'message'], ['pve1']))
      .toEqual({ ...row, status: "can't lock on (host)" })
  })

  it('returns the very row when there is nothing to hide from the caller', () => {
    const row = { status: 'failed on pve1' }

    expect(redactHostNamesIn(row, ['status'], null)).toBe(row)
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

describe('tenantHostNamesOrNull', () => {
  beforeEach(() => { m.tenantId.mockReset(); m.infra.mockReset() })

  it('the names of a vDC tenant', async () => {
    m.tenantId.mockResolvedValue('t-1')
    m.infra.mockResolvedValue({ kind: 'iaas', vdcScope: { nodesByConnection: new Map([['c1', new Set(['pve1'])]]) } })

    expect(await tenantHostNamesOrNull()).toEqual(['pve1'])
  })

  it('null, never an error, when the caller cannot be told (a job outside any request, a dead session)', async () => {
    m.tenantId.mockRejectedValue(new Error('Invalid or expired API token'))

    expect(await tenantHostNamesOrNull()).toBeNull()
  })
})

describe('withoutHostNamesInErrorResponse', () => {
  const asTenant = () => {
    m.tenantId.mockResolvedValue('t-1')
    m.infra.mockResolvedValue({ kind: 'iaas', vdcScope: { nodesByConnection: new Map([['c1', new Set(['pve1', 'pve2'])]]) } })
  }

  beforeEach(() => { m.tenantId.mockReset(); m.infra.mockReset() })

  it('clears the error and the message of a refusal, and keeps its status, headers and other fields', async () => {
    asTenant()
    const res = Response.json(
      { error: 'The guest is now on node pve2', message: 'see pve2', code: 'vm_moved', node: 'pve2' },
      { status: 409, headers: { 'x-request-id': 'r-1' } },
    )

    const out = await withoutHostNamesInErrorResponse(res)

    expect(out.status).toBe(409)
    expect(out.headers.get('x-request-id')).toBe('r-1')
    expect(out.headers.get('content-type')).toContain('application/json')
    expect(await out.json()).toEqual({ error: 'The guest is now on node (host)', message: 'see (host)', code: 'vm_moved', node: 'pve2' })
  })

  it('hands back the very response when it names no host, succeeded, or is not a JSON object', async () => {
    asTenant()
    const clean = Response.json({ error: 'Quota exceeded' }, { status: 409 })
    const success = Response.json({ data: 'UPID:pve1:1:2:3:qmstart:100:root@pam:' })
    const text = new Response('failed on pve1', { status: 500 })
    const list = Response.json(['pve1'], { status: 400 })
    const empty = new Response(null, { status: 500 })
    const broken = new Response('{', { status: 500, headers: { 'content-type': 'application/json' } })

    for (const res of [clean, success, text, list, empty, broken]) {
      expect(await withoutHostNamesInErrorResponse(res)).toBe(res)
    }
    expect(await clean.json()).toEqual({ error: 'Quota exceeded' })
  })

  it('hands back the very response to the provider, and when the caller cannot be told', async () => {
    const res = Response.json({ error: 'failed on pve1' }, { status: 500 })

    m.tenantId.mockResolvedValue('default')
    expect(await withoutHostNamesInErrorResponse(res)).toBe(res)

    m.tenantId.mockImplementation(async () => { throw new Error('no session') })
    expect(await withoutHostNamesInErrorResponse(res)).toBe(res)
  })
})

describe('redactHostNamesDeep', () => {
  it('clears every text of a nested answer, except under the keys the client sends back', () => {
    const detail = {
      task: { node: 'pve1', upid: 'UPID:pve1:1:2:3:vzdump:105:root@pam:', status: 'job errors on pve1', start: 1 },
      log: { header: ['INFO: starting new backup job: vzdump 105 --node pve1 --storage pbs'], guests: [{ vmid: 105, lines: [{ t: 'ERROR: pve1 is busy' }], reason: null }] },
      totalLines: 3,
    }

    expect(redactHostNamesDeep(detail, ['pve1'], ['node', 'upid'])).toEqual({
      task: { node: 'pve1', upid: 'UPID:pve1:1:2:3:vzdump:105:root@pam:', status: 'job errors on (host)', start: 1 },
      log: { header: ['INFO: starting new backup job: vzdump 105 --node (host) --storage pbs'], guests: [{ vmid: 105, lines: [{ t: 'ERROR: (host) is busy' }], reason: null }] },
      totalLines: 3,
    })
  })

  it('returns the very value when there is nothing to hide from the caller', () => {
    const detail = { task: { status: 'failed on pve1' } }

    expect(redactHostNamesDeep(detail, null)).toBe(detail)
  })
})
