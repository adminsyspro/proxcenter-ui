// src/lib/proxmox/tlsCapture.ts
//
// Reading and confirming the certificate of a PVE/PBS server (roadmap#226).
//
// probeTls() opens a TLS connection WITHOUT sending anything: no token leaves
// ProxCenter before the operator has seen what the server presented. It
// reports whether the system authorities already vouch for it, the presented
// certificate, and whether the address is among its names.
//
// resolveTrust() turns a confirmed probe into the anchor to keep. A PVE node
// certificate is signed by its cluster's authority (pve-root-ca.pem), which
// pveproxy does not send during the handshake and which only an authenticated
// call returns: the token goes out over a connection pinned to the exact
// certificate the operator confirmed, the authority is read, and kept only if
// it really signed that certificate. A PBS server, or any other self-signed
// certificate, is pinned as is.
import { X509Certificate } from "node:crypto"
import { isIP } from "node:net"

import { readCertificate } from "@/lib/connections/check/transport"

import { normalizeFingerprint, pemFingerprint, type TlsTrust } from "./tlsTrust"

const PROBE_TIMEOUT_MS = 8_000
const PVE_CA_ORGANIZATION = "PVE Cluster Manager CA"

export type PresentedCertificate = {
  commonName: string
  issuerCommonName: string
  issuerOrganization: string
  /** OU of a PVE authority: the cluster UUID. */
  clusterId: string | null
  fingerprint: string
  validTo: string
  selfSigned: boolean
  /** Issued by a Proxmox VE cluster authority. */
  pveNode: boolean
  pem: string
}

export type TlsProbe = {
  host: string
  port: number
  /** The system authorities vouch for it AND the address is in its names. */
  trustedBySystem: boolean
  nameMatches: boolean
  presented: PresentedCertificate
}

export class TlsProbeError extends Error {}

function dnField(dn: string, field: string): string {
  // X509Certificate.subject / issuer: one "KEY=value" per line.
  const line = dn.split("\n").find(l => l.startsWith(`${field}=`))
  return line ? line.slice(field.length + 1) : ""
}

export function describeCertificate(cert: X509Certificate): PresentedCertificate {
  const issuerOrganization = dnField(cert.issuer, "O")
  const pveNode = issuerOrganization === PVE_CA_ORGANIZATION
  return {
    commonName: dnField(cert.subject, "CN"),
    issuerCommonName: dnField(cert.issuer, "CN"),
    issuerOrganization,
    clusterId: pveNode ? dnField(cert.issuer, "OU") || null : null,
    fingerprint: normalizeFingerprint(cert.fingerprint256),
    validTo: new Date(cert.validTo).toISOString(),
    selfSigned: cert.subject === cert.issuer && cert.checkIssued(cert) && cert.verify(cert.publicKey),
    pveNode,
    pem: cert.toString(),
  }
}

/** Whether `host` (name or IP) is among the names of the certificate. */
export function certificateNamesHost(cert: X509Certificate, host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "")
  return isIP(bare) ? cert.checkIP(bare) !== undefined : cert.checkHost(bare) !== undefined
}

export function parseEndpoint(baseUrl: string): { host: string; port: number } {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new TlsProbeError(`Invalid address: ${baseUrl}`)
  }
  if (url.protocol !== "https:") throw new TlsProbeError("The address must start with https://")
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return { host, port: url.port ? Number(url.port) : 443 }
}

/** The origin a token is bound to: scheme, host and port. */
export function connectionOrigin(baseUrl: string): string {
  try {
    const url = new URL(baseUrl)
    return `${url.protocol}//${url.hostname.toLowerCase()}:${url.port || (url.protocol === "https:" ? "443" : "80")}`
  } catch {
    return baseUrl.trim().toLowerCase()
  }
}

/**
 * Reads what the server presents, through the read-only probe of the
 * connection check: the handshake completes whatever the chain, nothing is
 * written on the socket, and the verdict of the system authorities comes
 * back in `authorized`.
 */
export async function probeTls(baseUrl: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<TlsProbe> {
  const { host, port } = parseEndpoint(baseUrl)
  const endpoint = `https://${isIP(host) === 6 ? `[${host}]` : host}:${port}`
  let info: Awaited<ReturnType<typeof readCertificate>>
  try {
    info = await readCertificate(endpoint, timeoutMs)
  } catch (e: any) {
    throw new TlsProbeError(`Unable to reach ${host}:${port}: ${e?.message || e}`)
  }
  if (!info.pem) throw new TlsProbeError(`Unable to read the certificate of ${host}:${port}`)
  const cert = new X509Certificate(info.pem)
  const nameMatches = certificateNamesHost(cert, host)
  return {
    host,
    port,
    trustedBySystem: info.authorized && nameMatches,
    nameMatches,
    presented: describeCertificate(cert),
  }
}

/** Whether a confirmed anchor vouches for a presented certificate (PEM). */
export function trustVouchesFor(trust: TlsTrust, presentedPem: string, nameMatches: boolean): boolean {
  const leaf = new X509Certificate(presentedPem)
  if (trust.kind === "certificate") return normalizeFingerprint(leaf.fingerprint256) === trust.fingerprint
  const now = Date.now()
  if (Date.parse(leaf.validFrom) > now || Date.parse(leaf.validTo) < now) return false
  const ca = new X509Certificate(trust.pem)
  return leaf.checkIssued(ca) && leaf.verify(ca.publicKey) && (!trust.checkName || nameMatches)
}

/** trustVouchesFor, the name judged on `host`; false without a certificate. */
export function trustVouchesForPem(trust: TlsTrust, presentedPem: string | undefined, host: string): boolean {
  if (!presentedPem) return false
  try {
    return trustVouchesFor(trust, presentedPem, certificateNamesHost(new X509Certificate(presentedPem), host))
  } catch {
    return false
  }
}

/** The anchor for an exact certificate. */
export function certificateTrust(pem: string): TlsTrust {
  return { kind: "certificate", pem, fingerprint: pemFingerprint(pem), checkName: true }
}

/**
 * Among the PEM files a PVE node lists, the authority that signed `leafPem`.
 * Its key identifier must match AND its signature must verify.
 */
export function findIssuingAuthority(leafPem: string, candidates: string[]): string | null {
  const leaf = new X509Certificate(leafPem)
  for (const pem of candidates) {
    let ca: X509Certificate
    try {
      ca = new X509Certificate(pem)
    } catch {
      continue
    }
    if (!ca.ca) continue
    if (leaf.checkIssued(ca) && leaf.verify(ca.publicKey)) return ca.toString()
  }
  return null
}

export type CertificatesInfoReader = (pinned: TlsTrust) => Promise<string[]>

export type ResolvedTrust = {
  trust: TlsTrust
  /** The authority could not be read (token without Sys.Audit): node certificate pinned instead. */
  authorityUnreadable: boolean
}

/**
 * The anchor to keep for a confirmed probe. `readCertificates` lists the PEM
 * files of a node, over a connection pinned to the presented certificate.
 */
export async function resolveTrust(probe: TlsProbe, readCertificates: CertificatesInfoReader | null): Promise<ResolvedTrust> {
  const leaf = certificateTrust(probe.presented.pem)
  if (probe.presented.selfSigned || !probe.presented.pveNode || !readCertificates) {
    return { trust: leaf, authorityUnreadable: false }
  }
  let candidates: string[] = []
  try {
    candidates = await readCertificates({ ...leaf, checkName: false })
  } catch {
    return { trust: leaf, authorityUnreadable: true }
  }
  const authority = findIssuingAuthority(probe.presented.pem, candidates)
  if (!authority) return { trust: leaf, authorityUnreadable: true }
  return {
    trust: { kind: "cluster_ca", pem: authority, fingerprint: pemFingerprint(authority), checkName: probe.nameMatches },
    authorityUnreadable: false,
  }
}

/** What the confirmation window shows about a certificate or an authority. */
export type CertificateView = {
  commonName: string
  issuerCommonName: string
  issuerOrganization: string
  clusterId: string | null
  fingerprint: string
  validTo: string
  selfSigned: boolean
  pveNode: boolean
}

export function certificateView(c: PresentedCertificate): CertificateView {
  const { pem: _pem, ...view } = c
  return view
}

export function authorityView(pem: string): CertificateView {
  return certificateView(describeCertificate(new X509Certificate(pem)))
}
