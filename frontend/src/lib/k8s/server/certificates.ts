// Expiry of the certificates a cluster depends on: the API server's (read
// from the TLS handshake), the authority ProxCenter trusts, and the client
// certificate ProxCenter signs in with when its credential is one (k3s and
// kubeadm issue them for a year). The handshake goes through the same
// SSRF-guarded agent as every call to the cluster; the answer is kept an hour
// (a minute after a failed handshake).

import https from 'node:https'
import { X509Certificate } from 'node:crypto'
import { buildGuardedTransport } from './ssrf'
import { splitCertKeyPem, type BuildKubeClientInput } from './client'

export type CertId = 'apiserver' | 'ca' | 'client'

export interface CertInfo {
  id: CertId
  subject: string
  /** ISO 8601. */
  notAfter: string
}

export interface ClusterCertificates {
  certificates: CertInfo[]
  apiServerError?: 'unreachable' | 'blocked'
}

/** verify false: an unchecked handshake that only reads the certificate, with no credential presented. */
type PeerReader = (input: BuildKubeClientInput, opts?: { verify: boolean }) => Promise<string>

/** TLS errors that mean the certificate itself is at fault (expired, untrusted, wrong name): read it unchecked. */
const CERT_ERRORS = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
])

const TTL_MS = 60 * 60_000
/** A failed handshake is asked again sooner: the server may only have been restarting. */
const FAILED_TTL_MS = 60_000
const HANDSHAKE_TIMEOUT_MS = 5_000
const cache = new Map<string, { at: number; value: ClusterCertificates }>()

export function clearCertificateCache(): void {
  cache.clear()
}

export function certInfoFromPem(id: CertId, pem: string): CertInfo | null {
  try {
    const cert = new X509Certificate(pem)
    return { id, subject: cert.subject.replaceAll('\n', ', '), notAfter: new Date(cert.validTo).toISOString() }
  } catch {
    return null
  }
}

/** The API server's certificate as PEM, from the handshake of a GET /version (its answer is not read). */
export const readPeerCertificate: PeerReader = (input, opts) => new Promise((resolve, reject) => {
  const verify = opts?.verify !== false
  const tls: Parameters<typeof buildGuardedTransport>[0] = { caData: input.caData, serverName: input.serverName, insecure: verify ? input.insecure : true }
  if (verify && input.cred.type === 'client_cert') {
    const { certPem, keyPem } = splitCertKeyPem(input.cred.value)
    tls.certData = certPem
    tls.keyData = keyPem
  }
  const { agent } = buildGuardedTransport(tls)
  const req = https.get(new URL('/version', input.server), { agent: agent as https.Agent, timeout: HANDSHAKE_TIMEOUT_MS }, res => {
    const raw = (res.socket as import('node:tls').TLSSocket).getPeerCertificate?.()?.raw
    res.resume()
    if (!raw) { reject(new Error('no peer certificate')); return }
    resolve(new X509Certificate(raw).toString())
  })
  req.on('timeout', () => req.destroy(new Error('timeout')))
  req.on('error', reject)
})

function clientCertPem(input: BuildKubeClientInput): string | null {
  if (input.cred.type !== 'client_cert') return null
  return /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(input.cred.value)?.[0] ?? null
}

/** The API server's certificate; when the certificate itself fails the check (expired...), read again unchecked. */
async function peerPem(input: BuildKubeClientInput, peer: PeerReader): Promise<string> {
  try {
    return await peer(input)
  } catch (e) {
    if (!CERT_ERRORS.has(String((e as { code?: string })?.code ?? ''))) throw e
    return peer(input, { verify: false })
  }
}

/** The certificates of the cluster with their expiry; the authority and the client one are read locally. */
export async function readClusterCertificates(input: BuildKubeClientInput, peer: PeerReader = readPeerCertificate): Promise<ClusterCertificates> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < (hit.value.apiServerError ? FAILED_TTL_MS : TTL_MS)) return hit.value

  const value: ClusterCertificates = { certificates: [] }
  try {
    const api = certInfoFromPem('apiserver', await peerPem(input, peer))
    if (api) value.certificates.push(api)
  } catch (e) {
    value.apiServerError = String((e as Error)?.message ?? '').startsWith('SSRF guard') ? 'blocked' : 'unreachable'
  }
  const ca = input.caData ? certInfoFromPem('ca', input.caData) : null
  if (ca) value.certificates.push(ca)
  const clientPem = clientCertPem(input)
  const client = clientPem ? certInfoFromPem('client', clientPem) : null
  if (client) value.certificates.push(client)

  cache.set(key, { at: Date.now(), value })
  return value
}
