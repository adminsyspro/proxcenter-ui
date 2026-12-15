// src/app/api/v1/connections/[id]/tls/route.ts
//
// "Verify certificate" of an existing PVE/PBS connection (roadmap#226), the
// lock icon of the connection list.
//
// GET  where the connection stands and, when it is not verified (or its
//      certificate changed), what the confirmation window shows.
// POST { fingerprint } the operator confirmed: the anchor is stored and
//      verification turned on; without fingerprint, only when the system
//      authorities already vouch for the server.
import { X509Certificate } from "node:crypto"

import { NextResponse } from "next/server"

import { withAudit } from "@/lib/audit/withAudit"
import { invalidateConnectionCache } from "@/lib/connections/getConnection"
import {
  TlsConfirmationRequired,
  confirmationResponseBody,
  confirmingActor,
  establishTrust,
  type TlsConfirmationView,
} from "@/lib/connections/tlsTrustService"
import { decryptSecret } from "@/lib/crypto/secret"
import { prisma } from "@/lib/db/prisma"
import { invalidateInventoryCache } from "@/lib/cache/inventoryCache"
import { orchestratorFetch } from "@/lib/orchestrator/client"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { authorityView, probeTls, TlsProbeError, type CertificateView } from "@/lib/proxmox/tlsCapture"
import { TLS_TRUST_SELECT, normalizeFingerprint, tlsTrustColumns, tlsTrustFromRow, type TlsTrust } from "@/lib/proxmox/tlsTrust"
import { getCurrentTenantId, getSessionPrisma } from "@/lib/tenant"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"

export const runtime = "nodejs"

type RouteCtx = { params: Promise<{ id: string }> }

const TRUST_ROW_SELECT = {
  id: true,
  name: true,
  type: true,
  baseUrl: true,
  insecureTLS: true,
  apiTokenEnc: true,
  tlsConfirmedBy: true,
  tlsConfirmedAt: true,
  ...TLS_TRUST_SELECT,
} as const

/**
 * The connection, if the caller's tenant may manage it: its own rows, and the
 * whole fleet for the provider (as DELETE and usage do). Anything else is
 * answered as not found.
 */
async function loadRow(id: string) {
  const scoped = await getSessionPrisma()
  const row =
    (await scoped.connection.findUnique({ where: { id }, select: TRUST_ROW_SELECT })) ??
    ((await getCurrentTenantId()) === DEFAULT_TENANT_ID
      ? await prisma.connection.findUnique({ where: { id }, select: TRUST_ROW_SELECT })
      : null)
  if (!row || (row.type !== "pve" && row.type !== "pbs")) return null
  return row
}

type Row = NonNullable<Awaited<ReturnType<typeof loadRow>>>

type CurrentTrust = {
  kind: TlsTrust["kind"]
  fingerprint: string
  checkName: boolean
  confirmedBy: string | null
  confirmedAt: string | null
  anchor: CertificateView
}

function currentOf(row: Row, trust: TlsTrust): CurrentTrust {
  return {
    kind: trust.kind,
    fingerprint: trust.fingerprint,
    checkName: trust.checkName,
    confirmedBy: row.tlsConfirmedBy,
    confirmedAt: row.tlsConfirmedAt ? row.tlsConfirmedAt.toISOString() : null,
    anchor: authorityView(trust.pem),
  }
}

/** Whether the anchor still vouches for what the server presents now. */
function anchorStillVouches(trust: TlsTrust, presentedPem: string, nameMatches: boolean): boolean {
  if (trust.kind === "certificate") {
    return normalizeFingerprint(new X509Certificate(presentedPem).fingerprint256) === trust.fingerprint
  }
  const leaf = new X509Certificate(presentedPem)
  const ca = new X509Certificate(trust.pem)
  return leaf.checkIssued(ca) && leaf.verify(ca.publicKey) && (!trust.checkName || nameMatches)
}

type TlsStatus =
  | { status: "verified"; current: CurrentTrust }
  | { status: "system" }
  | { status: "insecure" | "changed"; current: CurrentTrust | null; confirmation: TlsConfirmationView | null; systemTrusted: boolean }

async function statusOf(row: Row): Promise<TlsStatus> {
  const trust = tlsTrustFromRow(row)
  const apiToken = decryptSecret(row.apiTokenEnc)
  const type = row.type as "pve" | "pbs"

  if (!row.insecureTLS && !trust) return { status: "system" }

  if (!row.insecureTLS && trust) {
    const probe = await probeTls(row.baseUrl)
    if (anchorStillVouches(trust, probe.presented.pem, probe.nameMatches)) {
      return { status: "verified", current: currentOf(row, trust) }
    }
    // Changed: the token has never gone to this certificate, the window
    // shows what the server presents now and nothing is sent.
    try {
      await establishTrust({ type, baseUrl: row.baseUrl, apiToken, previousFingerprint: trust.fingerprint })
      return { status: "changed", current: currentOf(row, trust), confirmation: null, systemTrusted: true }
    } catch (e) {
      if (e instanceof TlsConfirmationRequired) {
        return { status: "changed", current: currentOf(row, trust), confirmation: e.view, systemTrusted: false }
      }
      throw e
    }
  }

  // Not verified: the token already reaches this server, so the cluster
  // authority can be read and shown before the confirmation.
  try {
    await establishTrust({ type, baseUrl: row.baseUrl, apiToken, tokenAlreadyInUse: true })
    return { status: "insecure", current: null, confirmation: null, systemTrusted: true }
  } catch (e) {
    if (e instanceof TlsConfirmationRequired) {
      return { status: "insecure", current: null, confirmation: e.view, systemTrusted: false }
    }
    throw e
  }
}

export async function GET(_req: Request, ctx: RouteCtx) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied
  const { id } = await ctx.params
  // Reading the authority sends the connection's token: manage right.
  const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, "connection", id)
  if (denied) return denied

  const row = await loadRow(id)
  if (!row) return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  try {
    return NextResponse.json({ data: await statusOf(row) })
  } catch (e: any) {
    const status = e instanceof TlsProbeError ? 502 : 500
    return NextResponse.json({ error: e?.message || String(e) }, { status })
  }
}

async function handlePost(req: Request, ctx: RouteCtx) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied
  const { id } = await ctx.params
  const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, "connection", id)
  if (denied) return denied

  const body = await req.json().catch(() => ({}))
  const fingerprint = typeof body?.fingerprint === "string" && /^[0-9A-Fa-f:]{64,95}$/.test(body.fingerprint) ? body.fingerprint : null

  const row = await loadRow(id)
  if (!row) return NextResponse.json({ error: "Connection not found" }, { status: 404 })

  let trust: TlsTrust | null
  try {
    trust = await establishTrust({
      type: row.type as "pve" | "pbs",
      baseUrl: row.baseUrl,
      apiToken: decryptSecret(row.apiTokenEnc),
      confirmFingerprint: fingerprint,
      tokenAlreadyInUse: row.insecureTLS,
      previousFingerprint: row.tlsTrustFingerprint,
    })
  } catch (e: any) {
    if (e instanceof TlsConfirmationRequired) return NextResponse.json(confirmationResponseBody(e), { status: 409 })
    const status = e instanceof TlsProbeError ? 502 : 500
    return NextResponse.json({ error: e?.message || String(e) }, { status })
  }

  const data: Record<string, unknown> = {
    insecureTLS: false,
    ...tlsTrustColumns(trust, trust ? await confirmingActor() : null),
  }
  if (row.type === "pbs" && trust?.kind === "certificate") data.fingerprint = trust.fingerprint

  await prisma.connection.update({ where: { id }, data })
  invalidateConnectionCache(id)
  invalidateInventoryCache()
  orchestratorFetch("/connections/reload", { method: "POST" }).catch(() => {})

  const { audit } = await import("@/lib/audit")
  await audit({
    action: "update",
    category: "connections",
    resourceType: "connection",
    resourceId: id,
    resourceName: row.name,
    details: {
      tlsVerification: "on",
      tlsTrust: trust ? { kind: trust.kind, fingerprint: trust.fingerprint, checkName: trust.checkName } : "system authorities",
      previous: row.insecureTLS ? "not verified" : row.tlsTrustFingerprint,
    },
    status: "success",
  })

  const updated = await loadRow(id)
  return NextResponse.json({ data: updated ? await statusOf(updated) : null })
}

export const POST = withAudit({ category: "connections", resourceType: "connection", resourceParam: "id" }, handlePost)
