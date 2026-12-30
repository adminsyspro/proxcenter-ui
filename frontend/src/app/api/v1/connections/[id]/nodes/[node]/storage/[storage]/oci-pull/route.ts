import { NextResponse } from "next/server"

import { getConnectionById } from "@/lib/connections/getConnection"
import { buildStorageResourceId, checkPermission, PERMISSIONS } from "@/lib/rbac"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { pullOciImage } from "@/lib/proxmox/ociRegistry"
import { isOciFilename, isOciImageReference } from "@/lib/oci/reference"

export const runtime = "nodejs"

// POST /api/v1/connections/{id}/nodes/{node}/storage/{storage}/oci-pull
// Has {node} pull an OCI image into {storage} as a container template
// (Proxmox VE 9.1). Body: { reference: "repository:tag", filename?: string }
async function postHandler(
  req: Request,
  ctx: { params: Promise<{ id: string; node: string; storage: string }> }
) {
  try {
    const { id, node, storage } = await ctx.params

    // Judged on the storage itself, as every download into a storage (#921).
    const denied = await checkPermission(PERMISSIONS.STORAGE_UPLOAD, "storage", buildStorageResourceId(id, storage))
    if (denied) return denied

    // The node reaches any registry host it is given, from the provider
    // network: a vDC tenant never has it do so.
    const iaasDenied = await denyIaasTenant()
    if (iaasDenied) return iaasDenied

    const body = await req.json().catch(() => null)
    const reference = typeof body?.reference === "string" ? body.reference.trim() : ""
    if (!isOciImageReference(reference)) {
      return NextResponse.json(
        { error: "reference must be an OCI image with its tag, such as nginx:latest or registry.example.com:5000/team/app:1.2" },
        { status: 400 }
      )
    }

    const filename = typeof body?.filename === "string" ? body.filename.trim() : ""
    if (filename && !isOciFilename(filename)) {
      return NextResponse.json(
        { error: "filename may only hold letters, digits, dots, dashes, plus signs and underscores" },
        { status: 400 }
      )
    }

    const conn = await getConnectionById(id)
    const upid = await pullOciImage(conn, node, storage, reference, filename || undefined)

    const { audit } = await import("@/lib/audit")
    await audit({
      action: "import",
      category: "storage",
      resourceType: "storage",
      resourceId: storage,
      details: { node, connectionId: id, reference, filename: filename || undefined, operation: "oci-pull" },
    })

    return NextResponse.json({ success: true, data: upid })
  } catch (e: any) {
    console.error("Error pulling OCI image:", e)
    const status = [403, 501, 502].includes(e?.statusCode) ? e.statusCode : 500
    return NextResponse.json({ error: e?.message || String(e) }, { status })
  }
}

export const POST = withAudit({ category: "storage", resourceType: "storage", resourceParam: "storage", action: "import" }, withPublicApiGuard("storage-oci-pull", postHandler))
