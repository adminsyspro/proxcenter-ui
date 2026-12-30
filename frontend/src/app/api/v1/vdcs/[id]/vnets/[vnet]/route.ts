import { NextResponse } from "next/server"

import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import type { Principal } from "@/lib/auth/principal"
import { prisma } from "@/lib/db/prisma"
import { updateVnetForTenant, deleteVnetForTenant } from "@/lib/vdc/vnets"
import { pickVnetByRef, vnetRefFilter } from "@/lib/vdc/vnetRef"
import { checkVnetPermission, isTenantVnetCaller, resolveVnetTenant } from "@/lib/vdc/vnetPermission"
import { PERMISSIONS } from "@/lib/rbac"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

// The [vnet] segment names the VNet of the vDC by its display name, its
// Proxmox name or its id (lib/vdc/vnetRef).
type RouteContext = {
  params: Promise<{ id: string; vnet: string }> | { id: string; vnet: string }
  principal?: Principal
}

// GET /api/v1/vdcs/{id}/vnets/{vnet}
async function getHandler(_req: Request, ctx: RouteContext) {
  try {
    const params = await Promise.resolve(ctx.params)
    const vdcId = (params as any)?.id
    const ref = (params as any)?.vnet
    if (!vdcId || !ref) return NextResponse.json({ error: "Missing params" }, { status: 400 })

    const denied = await checkVnetPermission(ctx.principal, vdcId, PERMISSIONS.SDN_VNET_VIEW)
    if (denied) return denied

    const tenantId = await resolveVnetTenant(vdcId)
    const rows = await prisma.vdcVnet.findMany({
      where: { vdcId, vdc: { tenantId }, ...vnetRefFilter(ref) },
      include: { subnet: true },
    })
    const row = pickVnetByRef(rows, ref)

    if (!row) return NextResponse.json({ error: "VNet not found" }, { status: 404 })

    // Null for a pure L2 network (roadmap#18).
    const subnet = row.subnet
      ? {
          id: row.subnet.id,
          vnetId: row.subnet.vnetId,
          cidr: row.subnet.cidr,
          gateway: row.subnet.gateway,
          dnsServers: row.subnet.dnsServers
            ? row.subnet.dnsServers.split(',').map((s: string) => s.trim()).filter(Boolean)
            : [],
          ipamEnabled: row.subnet.ipamEnabled,
          createdAt: row.subnet.createdAt.toISOString(),
        }
      : null

    return NextResponse.json({
      data: {
        id: row.id,
        vdcId: row.vdcId,
        pveName: row.pveName,
        displayName: row.displayName ?? row.pveName,
        description: row.description ?? null,
        tag: row.tag,
        type: row.type ?? 'vxlan',
        bridge: row.bridge ?? null,
        zoneName: row.zoneName ?? null,
        firewall: row.firewall !== false,
        subnet,
        createdBy: row.createdBy ?? null,
        createdAt: row.createdAt.toISOString(),
      },
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

// PUT /api/v1/vdcs/{id}/vnets/{vnet}
async function putHandler(req: Request, ctx: RouteContext) {
  try {
    const params = await Promise.resolve(ctx.params)
    const vdcId = (params as any)?.id
    const ref = (params as any)?.vnet
    if (!vdcId || !ref) return NextResponse.json({ error: "Missing params" }, { status: 400 })

    const denied = await checkVnetPermission(ctx.principal, vdcId, PERMISSIONS.SDN_VNET_EDIT)
    if (denied) return denied

    const body = await req.json().catch(() => ({}))
    const patch: {
      description?: string
      firewall?: boolean
      subnet?: {
        dnsServers?: string[]
      }
    } = {}
    if (typeof body?.description === "string") patch.description = body.description.trim()
    // The VNet firewall is the provider's (#1539): a tenant's value is ignored.
    if (typeof body?.firewall === "boolean" && !(await isTenantVnetCaller(ctx.principal))) patch.firewall = body.firewall
    if (body?.subnet && typeof body.subnet === "object") {
      const s: any = {}
      if (Array.isArray(body.subnet.dnsServers)) {
        s.dnsServers = body.subnet.dnsServers.map((x: any) => String(x).trim()).filter(Boolean)
      } else if (typeof body.subnet.dnsServers === "string") {
        s.dnsServers = body.subnet.dnsServers.split(",").map((x: string) => x.trim()).filter(Boolean)
      }
      if (Object.keys(s).length > 0) patch.subnet = s
    }

    const tenantId = await resolveVnetTenant(vdcId)

    try {
      const vnet = await updateVnetForTenant(vdcId, tenantId, ref, patch)
      return NextResponse.json({ data: vnet })
    } catch (err: any) {
      const msg = err?.message || String(err)
      if (msg.includes("vDC not found") || (msg.includes("VNet") && msg.includes("not found"))) {
        return NextResponse.json({ error: msg }, { status: 404 })
      }
      // A VNet of a stretched tenant network is the provider's (#901).
      if (msg.includes("is managed by the provider")) return NextResponse.json({ error: msg }, { status: 403 })
      // DNS edit on a pure L2 network (roadmap#18).
      if (msg.includes("pure L2 network")) return NextResponse.json({ error: msg }, { status: 400 })
      throw err
    }
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

// DELETE /api/v1/vdcs/{id}/vnets/{vnet}
async function deleteHandler(_req: Request, ctx: RouteContext) {
  try {
    const params = await Promise.resolve(ctx.params)
    const vdcId = (params as any)?.id
    const ref = (params as any)?.vnet
    if (!vdcId || !ref) return NextResponse.json({ error: "Missing params" }, { status: 400 })

    const denied = await checkVnetPermission(ctx.principal, vdcId, PERMISSIONS.SDN_VNET_DELETE)
    if (denied) return denied

    const tenantId = await resolveVnetTenant(vdcId)

    try {
      const result = await deleteVnetForTenant(vdcId, tenantId, ref)
      if (result.deleted === false) {
        const count = result.attachmentCount
        return NextResponse.json(
          { error: `VNet in use by ${count} NIC(s)`, attachmentCount: count },
          { status: 409 }
        )
      }
      return NextResponse.json({ success: true })
    } catch (err: any) {
      const msg = err?.message || String(err)
      if (msg.includes("vDC not found") || (msg.includes("VNet") && msg.includes("not found"))) {
        return NextResponse.json({ error: msg }, { status: 404 })
      }
      // A VNet of a stretched tenant network is the provider's (#901).
      if (msg.includes("is managed by the provider")) return NextResponse.json({ error: msg }, { status: 403 })
      throw err
    }
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const GET = withPublicApiGuard("vdc-vnet-get", getHandler)
export const PUT = withAudit({ category: "sdn", resourceType: "vnet", resourceParam: "vnet" }, withPublicApiGuard("vdc-vnet-update", putHandler))
export const DELETE = withAudit({ category: "sdn", resourceType: "vnet", resourceParam: "vnet" }, withPublicApiGuard("vdc-vnet-delete", deleteHandler))
