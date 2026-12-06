/**
 * roadmap#285: opening a noVNC or SPICE session, shared by the console routes
 * and the VDI connect route. A VDI session id rides along in the stored entry
 * so ws-proxy can report when the stream ends.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pveFetch = vi.hoisted(() => vi.fn<(...a: any[]) => Promise<any>>())
vi.mock('@/lib/proxmox/client', () => ({ pveFetch }))
vi.mock('@/lib/console/spiceConfig', () => ({
  parseSpiceConfig: () => ({ proxyticket: 'pt', proxyHost: '10.0.0.1', proxyPort: 3128, tlsPort: 61000, ca: 'CA', hostSubject: 'CN=x', password: 'spw' }),
}))

import { readMultiUse, takeSingleUse } from './session'
import { openSpiceSession, openVncSession } from './open'

const conn = { baseUrl: 'https://pve:8006', apiToken: 'tok', insecureDev: false }

beforeEach(() => {
  pveFetch.mockReset().mockImplementation(async (_c, _p, _o, hooks?: any) => {
    hooks?.onResponse?.('https://pve-b:8006')
    return { port: 5900, ticket: 'PVEVNC:abc', upid: 'UPID:vnc' }
  })
})

describe('openVncSession', () => {
  it('stores the PVE ticket under an opaque id and returns the browser fields', async () => {
    const s = await openVncSession(conn, { node: 'pve1', type: 'qemu', vmid: '28601' })
    expect(s).toMatchObject({ wsUrl: `/ws/console/${s.sessionId}`, password: 'PVEVNC:abc', upid: 'UPID:vnc', port: 5900 })
    const stored = takeSingleUse(s.sessionId)
    expect(stored).toMatchObject({ baseUrl: 'https://pve-b:8006', node: 'pve1', type: 'qemu', vmid: '28601', port: 5900, ticket: 'PVEVNC:abc' })
    expect(stored.vdiSessionId).toBeUndefined()
  })

  it('carries the VDI session id to ws-proxy', async () => {
    const s = await openVncSession(conn, { node: 'pve1', type: 'qemu', vmid: '28601', vdiSessionId: 'vs-1' })
    expect(takeSingleUse(s.sessionId).vdiSessionId).toBe('vs-1')
  })
})

describe('openSpiceSession', () => {
  it('stores the SPICE bridge params with the VDI session id', async () => {
    pveFetch.mockResolvedValue({})
    const s = await openSpiceSession(conn, { node: 'pve1', vmid: '28601', vdiSessionId: 'vs-2' })
    expect(s).toMatchObject({ wsUrl: `/ws/spice/${s.sessionId}`, password: 'spw' })
    expect(readMultiUse(s.sessionId)).toMatchObject({ proxyticket: 'pt', tlsPort: 61000, node: 'pve1', vmid: '28601', vdiSessionId: 'vs-2' })
  })
})
