import { X509Certificate } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { request } from 'undici'

import { makeAuthority, makeNodeCert, makeSelfSigned, serveTls, type TestCert } from './tlsTestKit'
import {
  certificateChangedMessage,
  httpsAgentFor,
  normalizeFingerprint,
  pemFingerprint,
  tlsOptionsFor,
  tlsSessionFields,
  tlsTrustColumns,
  tlsTrustFromRow,
  undiciAgentFor,
  type TlsTransport,
  type TlsTrust,
} from './tlsTrust'

// tlsOptionsForSession in ws-proxy.mts must keep the same rules.
const { tlsOptionsForSession } = require('../../../ws-proxy.mts')

let authority: Awaited<ReturnType<typeof makeAuthority>>
let foreign: Awaited<ReturnType<typeof makeAuthority>>
let node: TestCert
let impostor: TestCert
let pbs: TestCert
const servers: Array<Awaited<ReturnType<typeof serveTls>>> = []

const serve = async (cert: TestCert) => {
  const s = await serveTls(cert)
  servers.push(s)
  return s
}

/** "ok" or the TLS error code the request ended on. */
async function reach(url: string, t: TlsTransport): Promise<string> {
  try {
    const res = await request(`${url}/api2/json/version`, { dispatcher: undiciAgentFor(t, 2_000) })
    await res.body.text()
    return 'ok'
  } catch (e: any) {
    return e?.code || e?.cause?.code || String(e?.message || e)
  }
}

beforeAll(async () => {
  authority = await makeAuthority()
  foreign = await makeAuthority('00000000-0000-0000-0000-000000000000')
  node = await makeNodeCert(authority, 'pve1', ['127.0.0.1', 'pve1'])
  impostor = await makeNodeCert(foreign, 'pve1', ['127.0.0.1', 'pve1'])
  pbs = await makeSelfSigned('pbs', ['pbs'])
}, 60_000)

afterAll(async () => {
  await Promise.all(servers.map(s => s.close()))
})

const clusterTrust = (checkName = true): TlsTrust => ({
  kind: 'cluster_ca',
  pem: authority.pem,
  fingerprint: pemFingerprint(authority.pem),
  checkName,
})

describe('tlsTrustFromRow', () => {
  it('is null without an anchor or with an unknown kind', () => {
    expect(tlsTrustFromRow(null)).toBeNull()
    expect(tlsTrustFromRow({ tlsTrustKind: 'cluster_ca', tlsTrustPem: null })).toBeNull()
    expect(tlsTrustFromRow({ tlsTrustKind: 'other', tlsTrustPem: authority.pem })).toBeNull()
  })

  it('reads an authority, its name check and computes a missing fingerprint', () => {
    const t = tlsTrustFromRow({ tlsTrustKind: 'cluster_ca', tlsTrustPem: authority.pem, tlsCheckName: false })
    expect(t).toMatchObject({ kind: 'cluster_ca', checkName: false, fingerprint: pemFingerprint(authority.pem) })
  })

  it('never drops the name check of an exact certificate', () => {
    const t = tlsTrustFromRow({ tlsTrustKind: 'certificate', tlsTrustPem: pbs.certPem, tlsTrustFingerprint: 'AA', tlsCheckName: false })
    expect(t?.checkName).toBe(true)
    expect(t?.fingerprint).toBe('AA')
  })
})

describe('tlsTrustColumns', () => {
  it('writes an anchor with who confirmed it, and clears everything for null', () => {
    const cols = tlsTrustColumns(clusterTrust(false), 'admin@lab')
    expect(cols).toMatchObject({ tlsTrustKind: 'cluster_ca', tlsCheckName: false, tlsConfirmedBy: 'admin@lab' })
    expect(cols.tlsConfirmedAt).toBeInstanceOf(Date)
    expect(tlsTrustColumns(null, 'admin@lab')).toEqual({
      tlsTrustKind: null, tlsTrustPem: null, tlsTrustFingerprint: null, tlsCheckName: true, tlsConfirmedBy: null, tlsConfirmedAt: null,
    })
  })
})

describe('fingerprints', () => {
  it('normalizes any form to AA:BB:..', () => {
    expect(normalizeFingerprint('ab:cd-ef 01')).toBe('AB:CD:EF:01')
    expect(normalizeFingerprint('')).toBe('')
  })

  it('matches what X509Certificate reports', () => {
    expect(pemFingerprint(node.certPem)).toBe(new X509Certificate(node.certPem).fingerprint256)
  })

  it('explains a changed certificate', () => {
    expect(certificateChangedMessage('AA', 'BB')).toMatch(/expected SHA-256 AA, got BB/)
  })
})

describe('tlsOptionsFor', () => {
  it('turns verification off only for an insecure connection', () => {
    expect(tlsOptionsFor({ insecureDev: true, tls: clusterTrust() })).toEqual({ rejectUnauthorized: false })
    expect(tlsOptionsFor({})).toEqual({ rejectUnauthorized: true })
  })

  it('replaces the system authorities by the cluster authority', () => {
    const o = tlsOptionsFor({ tls: clusterTrust() })
    expect(o).toEqual({ rejectUnauthorized: true, ca: authority.pem })
    expect(tlsOptionsFor({ tls: clusterTrust(false) }).checkServerIdentity?.('x', {} as any)).toBeUndefined()
  })
})

describe('agents against a real TLS server', () => {
  it('a cluster authority accepts its node and refuses another authority', async () => {
    const good = await serve(node)
    const bad = await serve(impostor)
    expect(await reach(good.url, { tls: clusterTrust() })).toBe('ok')
    expect(await reach(bad.url, { tls: clusterTrust() })).not.toBe('ok')
  })

  it('checks the name, unless the operator confirmed an address absent from the certificate', async () => {
    const good = await serve(node)
    const byName = good.url.replace('127.0.0.1', 'localhost') // localhost is not in the node certificate
    expect(await reach(byName, { tls: clusterTrust(true) })).toBe('ERR_TLS_CERT_ALTNAME_INVALID')
    expect(await reach(byName, { tls: clusterTrust(false) })).toBe('ok')
  })

  it('the system authorities refuse a private certificate; insecure accepts anything', async () => {
    const bad = await serve(impostor)
    expect(await reach(bad.url, {})).not.toBe('ok')
    expect(await reach(bad.url, { insecureDev: true })).toBe('ok')
  })

  it('an exact certificate accepts only itself, whatever its names', async () => {
    const server = await serve(pbs)
    const pin: TlsTrust = { kind: 'certificate', pem: pbs.certPem, fingerprint: pemFingerprint(pbs.certPem), checkName: true }
    expect(await reach(server.url, { tls: pin })).toBe('ok')
    const other = await serve(node)
    expect(await reach(other.url, { tls: pin })).not.toBe('ok')
  })

  it('shares one agent per anchor and timeout', () => {
    expect(undiciAgentFor({ tls: clusterTrust() }, 2_000)).toBe(undiciAgentFor({ tls: clusterTrust() }, 2_000))
    expect(undiciAgentFor({ tls: clusterTrust() }, 2_000)).not.toBe(undiciAgentFor({ tls: clusterTrust(false) }, 2_000))
    expect(httpsAgentFor({ insecureDev: true })).toBe(httpsAgentFor({ insecureDev: true }))
    expect(httpsAgentFor({ insecureDev: true }).options.rejectUnauthorized).toBe(false)
  })
})

describe('console sessions (ws-proxy.mts)', () => {
  it('carries the anchor as plain data, none for an insecure connection', () => {
    expect(tlsSessionFields({ insecureDev: true, tls: clusterTrust() })).toEqual({ insecure: true, tls: null })
    expect(tlsSessionFields({ tls: clusterTrust() })).toEqual({ insecure: false, tls: clusterTrust() })
  })

  it('ws-proxy rebuilds the same options from the session', () => {
    expect(tlsOptionsForSession({})).toEqual({ rejectUnauthorized: false }) // session older than the field
    expect(tlsOptionsForSession({ insecure: true })).toEqual({ rejectUnauthorized: false })
    expect(tlsOptionsForSession({ insecure: false, tls: null })).toEqual({ rejectUnauthorized: true })
    expect(tlsOptionsForSession({ insecure: false, tls: clusterTrust() })).toEqual({ rejectUnauthorized: true, ca: authority.pem })
    const noName = tlsOptionsForSession({ insecure: false, tls: clusterTrust(false) })
    expect(noName.checkServerIdentity('x', {})).toBeUndefined()
    const fp = pemFingerprint(pbs.certPem)
    const exact = tlsOptionsForSession({ insecure: false, tls: { kind: 'certificate', pem: pbs.certPem, fingerprint: fp, checkName: true } })
    expect(exact.allowPartialTrustChain).toBe(true)
    expect(exact.checkServerIdentity('x', { fingerprint256: fp })).toBeUndefined()
    expect(exact.checkServerIdentity('x', { fingerprint256: 'AA:BB' })).toBeInstanceOf(Error)
  })
})
