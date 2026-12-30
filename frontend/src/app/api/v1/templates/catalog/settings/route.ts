// src/app/api/v1/templates/catalog/settings/route.ts
//
// Provider setting of the image catalog: whether the Proxmox nodes verify the
// certificate of the servers the catalog images come from. On by default.
import { NextResponse } from "next/server"

import { requireAdmin } from "@/lib/rbac"
import { getCurrentTenantId, DEFAULT_TENANT_ID } from "@/lib/tenant"
import { getCatalogNodeTlsVerify, setCatalogNodeTlsVerify } from "@/lib/templates/catalogStore"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

async function handlePut(req: Request) {
  try {
    const denied = await requireAdmin()
    if (denied) return denied

    // The catalog is global: only the provider tenant may change how it is fetched.
    const tenantId = await getCurrentTenantId()
    if (tenantId !== DEFAULT_TENANT_ID) {
      return NextResponse.json({ error: "Only the provider can change the image catalog settings" }, { status: 403 })
    }

    const body = await req.json().catch(() => null)
    if (!body || typeof body.nodeTlsVerify !== "boolean") {
      return NextResponse.json({ error: "nodeTlsVerify (boolean) is required" }, { status: 400 })
    }

    const previous = await getCatalogNodeTlsVerify()
    await setCatalogNodeTlsVerify(body.nodeTlsVerify)

    const { audit } = await import("@/lib/audit")
    await audit({
      action: "update",
      category: "templates",
      resourceType: "image_catalog",
      resourceName: "cloud-images",
      details: { setting: "nodeTlsVerify", from: previous, to: body.nodeTlsVerify },
      status: "success",
    })

    return NextResponse.json({ data: { nodeTlsVerify: body.nodeTlsVerify } })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const PUT = withAudit({ category: "templates", resourceType: "image_catalog", action: "update" }, handlePut)
