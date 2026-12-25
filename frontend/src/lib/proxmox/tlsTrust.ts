// src/lib/proxmox/tlsTrust.ts
//
// The one place that decides how ProxCenter checks the certificate of a
// Proxmox VE or Proxmox Backup Server connection (roadmap#226). Every client
// that talks to PVE or PBS (pveFetch, pbsFetch, uploads, consoles, file
// restore, Kubernetes install...) builds its TLS options or its agent here.
//
// Four states, read from the Connection row:
//   insecureTLS                 no verification at all (legacy, flagged in the UI)
//   no trust anchor             the system authorities and the host name
//   kind "cluster_ca"           the cluster's own authority ONLY, host name checked
//                               unless the operator confirmed an address absent
//                               from the node certificates (NAT, alias)
//   kind "certificate"          this exact certificate (PBS self-signed), byte
//                               for byte, the name is not checked
import { X509Certificate } from "node:crypto"
import https from "node:https"
import type { ConnectionOptions, PeerCertificate } from "node:tls"

import { Agent } from "undici"

export type TlsTrustKind = "cluster_ca" | "certificate"

export type TlsTrust = {
  kind: TlsTrustKind
  /** PEM of the authority (cluster_ca) or of the pinned certificate. */
  pem: string
  /** SHA-256 of that PEM's DER, AA:BB:... upper case. */
  fingerprint: string
  /** False only with cluster_ca: the address is not in the node certificates. */
  checkName: boolean
}

/** What a client needs to know to open a TLS connection to a PVE/PBS host. */
export type TlsTransport = {
  insecureDev?: boolean
  tls?: TlsTrust | null
}

/** Prisma select fragment: the columns tlsTrustFromRow reads. */
export const TLS_TRUST_SELECT = {
  tlsTrustKind: true,
  tlsTrustPem: true,
  tlsTrustFingerprint: true,
  tlsCheckName: true,
} as const

type TrustRow = {
  tlsTrustKind?: string | null
  tlsTrustPem?: string | null
  tlsTrustFingerprint?: string | null
  tlsCheckName?: boolean | null
}

export function tlsTrustFromRow(row: TrustRow | null | undefined): TlsTrust | null {
  if (!row?.tlsTrustPem) return null
  const kind = row.tlsTrustKind
  if (kind !== "cluster_ca" && kind !== "certificate") return null
  return {
    kind,
    pem: row.tlsTrustPem,
    fingerprint: row.tlsTrustFingerprint || pemFingerprint(row.tlsTrustPem),
    // The name check can only be dropped in front of a cluster's private
    // authority; any other value keeps it.
    checkName: kind === "cluster_ca" ? row.tlsCheckName !== false : true,
  }
}

/** The columns to write for a trust anchor (null clears them). */
export function tlsTrustColumns(trust: TlsTrust | null, confirmedBy: string | null) {
  return {
    tlsTrustKind: trust?.kind ?? null,
    tlsTrustPem: trust?.pem ?? null,
    tlsTrustFingerprint: trust?.fingerprint ?? null,
    tlsCheckName: trust ? trust.checkName : true,
    tlsConfirmedBy: trust ? confirmedBy : null,
    tlsConfirmedAt: trust ? new Date() : null,
  }
}

/** "abcdef..." or "AB:CD:..." to "AB:CD:...". */
export function normalizeFingerprint(fp: string): string {
  const hex = fp.replace(/[^0-9a-f]/gi, "").toUpperCase()
  return hex.match(/.{2}/g)?.join(":") ?? ""
}

/** SHA-256 fingerprint of a PEM certificate, in the AA:BB:... form Proxmox shows. */
export function pemFingerprint(pem: string): string {
  return normalizeFingerprint(new X509Certificate(pem).fingerprint256)
}

export type TlsOptions = Pick<ConnectionOptions, "rejectUnauthorized" | "ca" | "checkServerIdentity"> & {
  allowPartialTrustChain?: boolean
}

/** Message of a pinned certificate that no longer matches. */
export function certificateChangedMessage(expected: string, got: string): string {
  return (
    `The server certificate changed (expected SHA-256 ${expected}, got ${got}). ` +
    `Verify the certificate of this connection in Settings > Connections.`
  )
}

/**
 * Node TLS options for a connection. Used as `connect` options of an undici
 * Agent, as https.Agent options, or spread into tls.connect / new WebSocket.
 */
export function tlsOptionsFor(t: TlsTransport): TlsOptions {
  // Verification is off only for a connection left unverified by its operator.
  const verify = !t.insecureDev
  const trust = verify ? t.tls : null
  if (!trust) return { rejectUnauthorized: verify }
  if (trust.kind === "cluster_ca") {
    // `ca` replaces the system authorities: only this cluster's authority
    // can vouch for a node, public CAs included.
    return trust.checkName
      ? { rejectUnauthorized: true, ca: trust.pem }
      : { rejectUnauthorized: true, ca: trust.pem, checkServerIdentity: () => undefined }
  }
  // Exact certificate: it is its own trust anchor (allowPartialTrustChain also
  // covers a pinned certificate that is not self-signed), then the presented
  // certificate must be that one, whatever name it carries.
  const expected = trust.fingerprint
  return {
    rejectUnauthorized: true,
    ca: trust.pem,
    allowPartialTrustChain: true,
    checkServerIdentity: (_host: string, cert: PeerCertificate) => {
      const got = normalizeFingerprint(cert.fingerprint256 || "")
      return got === expected ? undefined : new Error(certificateChangedMessage(expected, got))
    },
  }
}

function agentKey(t: TlsTransport, connectTimeout: number): string {
  if (t.insecureDev) return `insecure|${connectTimeout}`
  if (!t.tls) return `system|${connectTimeout}`
  return `${t.tls.kind}|${t.tls.fingerprint}|${t.tls.checkName}|${connectTimeout}`
}

// One agent per trust anchor and timeout: connections that share an anchor
// share the pool, a renewed anchor gets a fresh one. Bounded by the number of
// distinct anchors, i.e. of clusters and PBS servers.
const undiciAgents = new Map<string, Agent>()
const httpsAgents = new Map<string, https.Agent>()

/** undici dispatcher for a connection. `allowH2: false`: pveproxy speaks HTTP/1.1. */
export function undiciAgentFor(t: TlsTransport, connectTimeout = 5_000): Agent {
  const key = agentKey(t, connectTimeout)
  let agent = undiciAgents.get(key)
  if (!agent) {
    agent = new Agent({ connect: { ...tlsOptionsFor(t), timeout: connectTimeout }, allowH2: false })
    undiciAgents.set(key, agent)
  }
  return agent
}

/** node:https agent for a connection (streamed uploads). */
export function httpsAgentFor(t: TlsTransport): https.Agent {
  const key = agentKey(t, 0)
  let agent = httpsAgents.get(key)
  if (!agent) {
    agent = new https.Agent({ ...tlsOptionsFor(t), keepAlive: false })
    httpsAgents.set(key, agent)
  }
  return agent
}

/**
 * The trust carried to the ws-proxy process with a console or shell session:
 * plain data, the other process rebuilds its options with the same rules
 * (ws-proxy.mts, tlsOptionsForSession).
 */
export function tlsSessionFields(t: TlsTransport): { insecure: boolean; tls: TlsTrust | null } {
  return { insecure: !!t.insecureDev, tls: t.insecureDev ? null : t.tls ?? null }
}
