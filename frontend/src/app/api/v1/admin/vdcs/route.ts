import { NextResponse } from "next/server"
import { getActingSession } from "@/lib/auth/actingUser"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { listVdcs, createVdc } from "@/lib/vdc"
import { mapCreateVdcError } from "@/lib/vdc/httpErrors"
import { audit } from "@/lib/audit"
import { requireProviderTenant } from "@/lib/tenant"
import type { Principal } from "@/lib/auth/principal"
import { filterToTokenPerimeter } from "@/lib/api-tokens/scope"
import { normalizeIdList } from "@/lib/templates/catalogGrants"
import { withAudit } from "@/lib/audit/withAudit"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"

export const runtime = "nodejs"

// GET /api/v1/admin/vdcs — list all vDCs (optionally filtered by ?tenantId=xxx)
async function handleGet(req: Request, ctx: { principal?: Principal }) {
  try {
    const providerGate = await requireProviderTenant()
    if (providerGate) return providerGate
    const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS_VIEW)
    if (denied) return denied

    const tenantId = new URL(req.url).searchParams.get("tenantId") || undefined
    const vdcs = await filterToTokenPerimeter(await listVdcs(tenantId), ctx?.principal, v => [v.connectionId])

    return NextResponse.json({ data: vdcs })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const GET = withPublicApiGuard("admin-vdcs-list", handleGet)

// POST /api/v1/admin/vdcs — create a vDC
async function handlePost(req: Request) {
  try {
    const providerGate = await requireProviderTenant()
    if (providerGate) return providerGate
    const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS_VDCS)
    if (denied) return denied

    const session = await getActingSession()
    const body = await req.json()

    // Validate required fields
    if (!body.tenantId || !body.connectionId || !body.name || !body.slug) {
      return NextResponse.json(
        { error: "tenantId, connectionId, name, and slug are required" },
        { status: 400 }
      )
    }

    // Validate slug format
    if (!/^[a-z0-9-]+$/.test(body.slug)) {
      return NextResponse.json(
        { error: "slug must contain only lowercase letters, numbers, and hyphens" },
        { status: 400 }
      )
    }

    // A vDC covers its whole cluster (nodes that join it later are added by
    // lib/vdc/nodeSync), so `nodes` is optional: absent or empty, it is the
    // cluster's node list now.
    let nodes: string[]
    if (Array.isArray(body.nodes) && body.nodes.length > 0) {
      nodes = body.nodes
    } else {
      try {
        const conn = await getConnectionById(body.connectionId)
        const live = await pveFetch<Array<{ node?: string }>>(conn, "/nodes")
        nodes = (live || []).map(n => n?.node).filter((n): n is string => typeof n === "string" && n !== "")
      } catch {
        nodes = []
      }
      if (nodes.length === 0) {
        return NextResponse.json(
          { error: "The cluster nodes could not be read. Retry, or send nodes explicitly." },
          { status: 502 }
        )
      }
    }

    if (typeof body.primaryStorage !== "string" || !body.primaryStorage.trim()) {
      return NextResponse.json(
        { error: "primaryStorage is required (a single shared storage advertising content=images)" },
        { status: 400 }
      )
    }

    const vdc = await createVdc(
      {
        tenantId: body.tenantId,
        connectionId: body.connectionId,
        name: body.name,
        slug: body.slug,
        description: body.description,
        nodes,
        primaryStorage: body.primaryStorage.trim(),
        sdnZoneName: body.sdnZoneName || undefined,
        sharedBridges: body.sharedBridges,
        vlanPools: body.vlanPools,
        storagePolicies: body.storagePolicies,
        computePolicy: body.computePolicy,
        allowBlankVms: typeof body.allowBlankVms === 'boolean' ? body.allowBlankVms : undefined,
        isoLibraries: Array.isArray(body.isoLibraries) ? body.isoLibraries : undefined,
        catalogGrants: body.catalogGrants && typeof body.catalogGrants === 'object'
          ? { imageIds: normalizeIdList(body.catalogGrants.imageIds), blueprintIds: normalizeIdList(body.catalogGrants.blueprintIds) }
          : undefined,
        transport: body.transport && typeof body.transport === 'object' ? body.transport : undefined,
        edgeModel: typeof body.edgeModel === 'string' ? body.edgeModel : undefined,
        evpnZoneId: typeof body.evpnZoneId === 'string' && body.evpnZoneId ? body.evpnZoneId : null,
        ownVxlanZone: body.ownVxlanZone === false ? false : undefined,
        quota: body.quota,
      },
      session?.user?.id ?? null
    )

    await audit({
      action: "create",
      category: "settings",
      resourceType: "vdc",
      resourceId: vdc.id,
      resourceName: vdc.name,
      details: {
        tenantId: body.tenantId,
        connectionId: body.connectionId,
        slug: body.slug,
        nodes,
        primaryStorage: body.primaryStorage,
      },
      status: "success",
    })

    return NextResponse.json({ data: vdc }, { status: 201 })
  } catch (e: any) {
    const { status, message } = mapCreateVdcError(e)
    return NextResponse.json({ error: message }, { status })
  }
}

export const POST = withAudit({ category: "admin", resourceType: "vdc" }, withPublicApiGuard("admin-vdc-create", handlePost))
