import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { makeAuthority, makeNodeCert, makeSelfSigned, serveTls, type TestCert } from '@/lib/proxmox/tlsTestKit'
import { pemFingerprint } from '@/lib/proxmox/tlsTrust'
import {
  certificateNamesHost,
  connectionOrigin,
  findIssuingAuthority,
  parseEndpoint,
  probeTls,
  resolveTrust,
  TlsProbeError,
  trustVouchesForPem,
} from '@/lib/proxmox/tlsCapture'

vi.mock('@/lib/rbac', () => ({
  getRBACContext: vi.fn(async () => ({ principal: { kind: 'session', userEmail: 'admin@lab.test', userId: 'u1' } })),
}))

import { TlsConfirmationRequired, confirmationResponseBody, confirmingActor, establishTrust } from './tlsTrustService'

let authority: Awaited<ReturnType<typeof makeAuthority>>
let node: TestCert
let pbsCert: TestCert
let impostor: TestCert
const servers: Array<Awaited<ReturnType<typeof serveTls>>> = []

/** A PVE node: /nodes, and /certificates/info listing the authority and the node certificate. */
async function servePve(cert: TestCert, opts: { infoStatus?: number } = {}) {
  const s = await serveTls(cert, (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api2/json/nodes') {
      res.end(JSON.stringify({ data: [{ node: 'pve2', status: 'offline' }, { node: 'pve1', status: 'online' }] }))
    } else if (req.url?.endsWith('/certificates/info')) {
      if (opts.infoStatus) {
        res.statusCode = opts.infoStatus
        res.end(JSON.stringify({ data: null }))
        return
      }
      res.end(JSON.stringify({ data: [{ filename: 'pve-root-ca.pem', pem: authority.pem }, { filename: 'pve-ssl.pem', pem: cert.certPem }] }))
    } else {
      res.end(JSON.stringify({ data: {} }))
    }
  })
  servers.push(s)
  return s
}

beforeAll(async () => {
  authority = await makeAuthority()
  node = await makeNodeCert(authority, 'pve1', ['127.0.0.1', 'pve1'])
  const foreign = await makeAuthority('11111111-1111-1111-1111-111111111111')
  impostor = await makeNodeCert(foreign, 'pve1', ['127.0.0.1'])
  pbsCert = await makeSelfSigned('pbs', ['pbs'])
}, 60_000)

afterAll(async () => {
  await Promise.all(servers.map(s => s.close()))
})

describe('tlsCapture helpers', () => {
  it('parses an https endpoint and refuses anything else', () => {
    expect(parseEndpoint('https://10.0.0.1:8006')).toEqual({ host: '10.0.0.1', port: 8006 })
    expect(parseEndpoint('https://[::1]/')).toEqual({ host: '::1', port: 443 })
    expect(() => parseEndpoint('http://10.0.0.1:8006')).toThrow(TlsProbeError)
    expect(() => parseEndpoint('not a url')).toThrow(TlsProbeError)
  })

  it('binds a token to scheme, host and port', () => {
    expect(connectionOrigin('https://PVE.lan:8006/')).toBe('https://pve.lan:8006')
    expect(connectionOrigin('https://pve.lan')).toBe('https://pve.lan:443')
    expect(connectionOrigin('https://pve.lan:8006')).not.toBe(connectionOrigin('https://pve.lan:8007'))
    expect(connectionOrigin('garbage ')).toBe('garbage')
  })

  it('knows which names a certificate carries', async () => {
    const { X509Certificate } = await import('node:crypto')
    const c = new X509Certificate(node.certPem)
    expect(certificateNamesHost(c, '127.0.0.1')).toBe(true)
    expect(certificateNamesHost(c, 'pve1')).toBe(true)
    expect(certificateNamesHost(c, '10.9.9.9')).toBe(false)
  })

  it('keeps only an authority that really signed the certificate', () => {
    expect(findIssuingAuthority(node.certPem, ['garbage', node.certPem, authority.pem])).toBe(authority.pem.trim() + '\n')
    expect(findIssuingAuthority(impostor.certPem, [authority.pem])).toBeNull()
  })
})

describe('trustVouchesForPem', () => {
  it('an authority vouches for the certificates it signed, by name unless confirmed otherwise', () => {
    const t = { kind: 'cluster_ca' as const, pem: authority.pem, fingerprint: pemFingerprint(authority.pem), checkName: true }
    expect(trustVouchesForPem(t, node.certPem, '127.0.0.1')).toBe(true)
    expect(trustVouchesForPem(t, node.certPem, '10.9.9.9')).toBe(false)
    expect(trustVouchesForPem({ ...t, checkName: false }, node.certPem, '10.9.9.9')).toBe(true)
    expect(trustVouchesForPem(t, impostor.certPem, '127.0.0.1')).toBe(false)
  })

  it('an exact certificate vouches only for itself; nothing to judge, nothing vouched', () => {
    const t = { kind: 'certificate' as const, pem: pbsCert.certPem, fingerprint: pemFingerprint(pbsCert.certPem), checkName: true }
    expect(trustVouchesForPem(t, pbsCert.certPem, 'anything')).toBe(true)
    expect(trustVouchesForPem(t, node.certPem, '127.0.0.1')).toBe(false)
    expect(trustVouchesForPem(t, undefined, 'x')).toBe(false)
    expect(trustVouchesForPem(t, 'not a pem', 'x')).toBe(false)
  })
})

describe('probeTls', () => {
  it('reads a PVE node certificate without sending anything', async () => {
    const s = await servePve(node)
    const p = await probeTls(s.url)
    expect(p).toMatchObject({ trustedBySystem: false, nameMatches: true })
    expect(p.presented).toMatchObject({ commonName: 'pve1', pveNode: true, selfSigned: false, clusterId: '8e5ba621-68b4-4c32-bc58-46b38687fd72' })
    expect(s.seen).toEqual([])
  })

  it('reports a self-signed certificate and an address absent from it', async () => {
    const s = await servePve(pbsCert)
    const p = await probeTls(s.url)
    expect(p).toMatchObject({ nameMatches: false })
    expect(p.presented).toMatchObject({ selfSigned: true, pveNode: false, clusterId: null })
  })

  it('fails with a readable error when nothing answers', async () => {
    await expect(probeTls('https://127.0.0.1:1', 1_000)).rejects.toThrow(TlsProbeError)
  })
})

describe('resolveTrust', () => {
  it('pins a self-signed certificate without reading anything', async () => {
    const s = await servePve(pbsCert)
    const r = await resolveTrust(await probeTls(s.url), null)
    expect(r.trust).toMatchObject({ kind: 'certificate', fingerprint: pemFingerprint(pbsCert.certPem) })
  })

  it('falls back to the node certificate when the authority cannot be read', async () => {
    const s = await servePve(node)
    const r = await resolveTrust(await probeTls(s.url), async () => { throw new Error('403') })
    expect(r).toMatchObject({ authorityUnreadable: true, trust: { kind: 'certificate' } })
  })

  it('falls back too when no listed authority signed the certificate', async () => {
    const s = await servePve(node)
    const r = await resolveTrust(await probeTls(s.url), async () => [node.certPem])
    expect(r).toMatchObject({ authorityUnreadable: true, trust: { kind: 'certificate' } })
  })
})

describe('establishTrust', () => {
  it('asks for a confirmation of a new address before sending the token', async () => {
    const s = await servePve(node)
    const e = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 'root@pam!t=secret' }).catch(x => x)
    expect(e).toBeInstanceOf(TlsConfirmationRequired)
    expect(e.view).toMatchObject({ authority: null, proposedKind: 'cluster_ca', nameMatches: true, confirmFingerprint: pemFingerprint(node.certPem) })
    expect(s.seen).toEqual([])
    expect(confirmationResponseBody(e)).toMatchObject({ code: 'tls_confirmation_required', tls: e.view })
  })

  it('once the node certificate is confirmed, reads and keeps the cluster authority', async () => {
    const s = await servePve(node)
    const trust = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 'root@pam!t=secret', confirmFingerprint: pemFingerprint(node.certPem).toLowerCase() })
    expect(trust).toMatchObject({ kind: 'cluster_ca', fingerprint: pemFingerprint(authority.pem), checkName: true })
    expect(s.seen.every(l => l.endsWith('auth=yes'))).toBe(true)
    expect(s.seen.some(l => l.includes('/nodes/pve1/certificates/info'))).toBe(true)
  })

  it('shows the authority right away for a connection whose token is already in use', async () => {
    const s = await servePve(node)
    const e = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 't', tokenAlreadyInUse: true }).catch(x => x)
    expect(e.view.authority).toMatchObject({ fingerprint: pemFingerprint(authority.pem), clusterId: '8e5ba621-68b4-4c32-bc58-46b38687fd72' })
    expect(e.view.confirmFingerprint).toBe(pemFingerprint(authority.pem))
    // and the authority fingerprint is accepted as the confirmation
    const trust = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 't', confirmFingerprint: pemFingerprint(authority.pem), tokenAlreadyInUse: true })
    expect(trust?.kind).toBe('cluster_ca')
  })

  it('a certificate swapped between the window and the save gets nothing: no token before the comparison', async () => {
    // The operator confirmed the genuine node certificate; the server now
    // presents another one claiming the PVE cluster authority as issuer.
    const s = await servePve(impostor)
    const e = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 't', confirmFingerprint: pemFingerprint(node.certPem), previousFingerprint: 'AA:BB' }).catch(x => x)
    expect(e).toBeInstanceOf(TlsConfirmationRequired)
    expect(e.view).toMatchObject({ changedFrom: 'AA:BB', authority: null, confirmFingerprint: pemFingerprint(impostor.certPem) })
    expect(s.seen).toEqual([])
  })

  it('an authority fingerprint is a confirmation only where the token already reaches the server', async () => {
    const s = await servePve(node)
    const e = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 't', confirmFingerprint: pemFingerprint(authority.pem) }).catch(x => x)
    expect(e).toBeInstanceOf(TlsConfirmationRequired)
    expect(s.seen).toEqual([])
  })

  it('a connection already in use whose authority no longer matches is shown again', async () => {
    const s = await servePve(impostor)
    const e = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 't', confirmFingerprint: pemFingerprint(authority.pem), tokenAlreadyInUse: true }).catch(x => x)
    expect(e).toBeInstanceOf(TlsConfirmationRequired)
  })

  it('pins a PBS certificate on confirmation, its name aside', async () => {
    const s = await servePve(pbsCert)
    const trust = await establishTrust({ type: 'pbs', baseUrl: s.url, apiToken: 'root@pam!t:s', confirmFingerprint: pemFingerprint(pbsCert.certPem) })
    expect(trust).toMatchObject({ kind: 'certificate', fingerprint: pemFingerprint(pbsCert.certPem) })
    expect(s.seen).toEqual([])
  })

  it('pins the node certificate alone when the token cannot read the authority', async () => {
    const s = await servePve(node, { infoStatus: 403 })
    const trust = await establishTrust({ type: 'pve', baseUrl: s.url, apiToken: 't', confirmFingerprint: pemFingerprint(node.certPem) })
    expect(trust).toMatchObject({ kind: 'certificate', fingerprint: pemFingerprint(node.certPem) })
  })
})

describe('confirmingActor', () => {
  it('names the account that confirmed', async () => {
    expect(await confirmingActor()).toBe('admin@lab.test')
  })
})
