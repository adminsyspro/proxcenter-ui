import { NextResponse } from "next/server"

import { getSessionPrisma } from "@/lib/tenant"
import { decryptSecret } from "@/lib/crypto/secret"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { denyIaasTenantCeph } from "@/lib/ceph/tenantGuard"
import { pveFetch } from "@/lib/proxmox/client"
import { withAudit } from "@/lib/audit/withAudit"
import { TLS_TRUST_SELECT, tlsTrustFromRow } from '@/lib/proxmox/tlsTrust'

export const runtime = "nodejs"

async function handlePost(_req: Request, ctx: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    const params = await Promise.resolve(ctx.params)
    const id = (params as any)?.id

    if (!id) return NextResponse.json({ error: "Missing params.id" }, { status: 400 })

    const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, "connection", id)

    if (denied) return denied

    // Ceph is a whole-cluster object: an IaaS tenant gets 404, before any database or PVE call.
    const cephDenied = await denyIaasTenantCeph()
    if (cephDenied) return cephDenied

    const prisma = await getSessionPrisma()
    const conn = await prisma.connection.findUnique({
      where: { id },
      select: { type: true, baseUrl: true, apiTokenEnc: true, insecureTLS: true, ...TLS_TRUST_SELECT, hasCeph: true },
    })

    if (!conn) return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    if (conn.type !== 'pve') return NextResponse.json({ error: "Only PVE connections support Ceph" }, { status: 400 })

    const apiToken = decryptSecret(conn.apiTokenEnc!)
    const transport = { baseUrl: conn.baseUrl, apiToken, insecureDev: conn.insecureTLS, tls: tlsTrustFromRow(conn) }
    let hasCeph = false

    try {
      const nodes = await pveFetch<any[]>(transport, "/nodes")
      const onlineNode = nodes?.find((n: any) => n.status === 'online') || nodes?.[0]

      if (onlineNode) {
        const cephStatus = await pveFetch<any>(
          transport,
          `/nodes/${encodeURIComponent(onlineNode.node)}/ceph/status`
        ).catch(() => null)

        hasCeph = !!(cephStatus?.health)
      }
    } catch {
      hasCeph = false
    }

    // Update only if changed
    if (hasCeph !== conn.hasCeph) {
      await prisma.connection.update({
        where: { id },
        data: { hasCeph },
      })
    }

    return NextResponse.json({ data: { hasCeph } })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const POST = withAudit({ category: "connections", resourceType: "detect_ceph", resourceParam: "id" }, handlePost)
