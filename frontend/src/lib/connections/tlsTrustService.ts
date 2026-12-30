// src/lib/connections/tlsTrustService.ts
//
// Certificate trust of a PVE/PBS connection, server side (roadmap#226): what
// the create, edit and "Verify certificate" routes share.
//
// establishTrust() is called with the address and, once the operator has
// seen the certificate, the fingerprint they confirmed. Without that
// fingerprint, and unless the system authorities already vouch for the
// server, it throws TlsConfirmationRequired carrying what the window shows:
// nothing has been sent to the server at that point, the token included.
import { pveFetch } from "@/lib/proxmox/client"
import {
  authorityView,
  certificateView,
  probeTls,
  resolveTrust,
  type CertificateView,
  type CertificatesInfoReader,
  type TlsProbe,
} from "@/lib/proxmox/tlsCapture"
import { normalizeFingerprint, type TlsTrust } from "@/lib/proxmox/tlsTrust"

export type ConnectionKind = "pve" | "pbs"

/** What the confirmation window shows, one line per field. */
export type TlsConfirmationView = {
  address: string
  /** The address is among the names of the presented certificate. */
  nameMatches: boolean
  presented: CertificateView
  /** The cluster authority, when it could be read (existing connections). */
  authority: CertificateView | null
  /** What ProxCenter will keep once confirmed. */
  proposedKind: "cluster_ca" | "certificate"
  /** The fingerprint the operator confirms: the authority's when shown, else the presented certificate's. */
  confirmFingerprint: string
  /** The connection's current anchor no longer vouches for the server. */
  changedFrom: string | null
  /** A PVE node certificate whose authority the token cannot read: the node certificate is pinned alone. */
  authorityUnreadable: boolean
}

export class TlsConfirmationRequired extends Error {
  readonly code = "tls_confirmation_required"
  constructor(readonly view: TlsConfirmationView) {
    super("The server certificate is not trusted yet: confirm its fingerprint")
  }
}

/** Lists the PEM files of a PVE node over a connection pinned to `pinned`. */
export function pveCertificatesReader(baseUrl: string, apiToken: string): CertificatesInfoReader {
  return async (pinned: TlsTrust) => {
    // No `id`: no failover to another node, the request stays on the pinned host.
    const conn = { baseUrl, apiToken, tls: pinned, behindProxy: true }
    const nodes = await pveFetch<Array<{ node: string; status?: string }>>(conn, "/nodes")
    const ordered = [...(nodes || [])].sort((a, b) => (a.status === "online" ? -1 : 0) - (b.status === "online" ? -1 : 0))
    for (const n of ordered) {
      try {
        const files = await pveFetch<Array<{ pem?: string }>>(conn, `/nodes/${encodeURIComponent(n.node)}/certificates/info`)
        const pems = (files || []).map(f => f.pem).filter((p): p is string => typeof p === "string" && p.length > 0)
        if (pems.length) return pems
      } catch {
        // next node
      }
    }
    throw new Error("certificates/info unreadable")
  }
}

function viewOf(
  baseUrl: string,
  probe: TlsProbe,
  resolved: { trust: TlsTrust; authorityUnreadable: boolean } | null,
  changedFrom: string | null,
): TlsConfirmationView {
  const authority = resolved?.trust.kind === "cluster_ca" ? authorityView(resolved.trust.pem) : null
  const proposedKind = resolved?.trust.kind ?? (probe.presented.pveNode && !probe.presented.selfSigned ? "cluster_ca" : "certificate")
  return {
    address: baseUrl,
    nameMatches: probe.nameMatches,
    presented: certificateView(probe.presented),
    authority,
    proposedKind,
    confirmFingerprint: authority?.fingerprint ?? probe.presented.fingerprint,
    changedFrom,
    authorityUnreadable: !!resolved?.authorityUnreadable,
  }
}

export type EstablishInput = {
  type: ConnectionKind
  baseUrl: string
  apiToken: string
  /** The fingerprint the operator confirmed, absent on the first attempt. */
  confirmFingerprint?: string | null
  /**
   * The token already serves this connection (existing connection, same
   * address): the authority may be read before the confirmation, so the
   * window can show its fingerprint.
   */
  tokenAlreadyInUse?: boolean
  /** Fingerprint of the anchor the connection had, for the "changed" line. */
  previousFingerprint?: string | null
}

/**
 * The anchor to store for a connection, or null when the system authorities
 * vouch for the server. Throws TlsConfirmationRequired until the operator has
 * confirmed the fingerprint the window showed.
 */
export async function establishTrust(input: EstablishInput): Promise<TlsTrust | null> {
  const probe = await probeTls(input.baseUrl)
  if (probe.trustedBySystem) return null

  const reader = input.type === "pve" ? pveCertificatesReader(input.baseUrl, input.apiToken) : null
  const confirmed = input.confirmFingerprint ? normalizeFingerprint(input.confirmFingerprint) : null

  if (!confirmed) {
    // A new address: nothing goes out before the operator has seen the
    // certificate. A connection already in service: its token already
    // reaches this server, the authority can be shown right away.
    const resolved = input.tokenAlreadyInUse ? await resolveTrust(probe, reader) : null
    throw new TlsConfirmationRequired(viewOf(input.baseUrl, probe, resolved, input.previousFingerprint ?? null))
  }

  // The presented certificate must still be the one the operator saw. Until
  // that is established nothing is sent: the authority is read with the
  // token, over a connection pinned to the presented certificate, so a
  // server that swapped its certificate between the window and the save
  // would receive the token before any comparison.
  const leafSeen = confirmed === probe.presented.fingerprint
  if (!leafSeen && !input.tokenAlreadyInUse) {
    throw new TlsConfirmationRequired(viewOf(input.baseUrl, probe, null, input.previousFingerprint ?? null))
  }
  const resolved = await resolveTrust(probe, reader)
  // A connection whose token already reaches this server was shown the
  // authority: its fingerprint, or the certificate's, is the confirmation.
  if (!leafSeen && confirmed !== resolved.trust.fingerprint) {
    throw new TlsConfirmationRequired(viewOf(input.baseUrl, probe, resolved, input.previousFingerprint ?? null))
  }
  return resolved.trust
}

/** The confirming account, for tlsConfirmedBy. */
export async function confirmingActor(): Promise<string | null> {
  const { getRBACContext } = await import("@/lib/rbac")
  const ctx = await getRBACContext()
  const p = ctx?.principal
  if (!p) return null
  return p.userEmail || (p.tokenId ? `token:${p.tokenId}` : p.userId || null)
}

/** JSON answer of a route when the operator still has to confirm. */
export function confirmationResponseBody(e: TlsConfirmationRequired) {
  return { error: e.message, code: e.code, tls: e.view }
}
