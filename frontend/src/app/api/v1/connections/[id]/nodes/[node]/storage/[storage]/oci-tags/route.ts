import { NextResponse } from "next/server"

import { getConnectionById } from "@/lib/connections/getConnection"
import { buildStorageResourceId, checkPermission, PERMISSIONS } from "@/lib/rbac"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { queryOciRepoTags } from "@/lib/proxmox/ociRegistry"
import { isOciRepository } from "@/lib/oci/reference"

export const runtime = "nodejs"

// GET /api/v1/connections/{id}/nodes/{node}/storage/{storage}/oci-tags?reference=<repository>
// The tags of an OCI repository, read by {node} from the registry, to pick
// the image to pull into {storage} (Proxmox VE 9.1).
async function getHandler(
  req: Request,
  ctx: { params: Promise<{ id: string; node: string; storage: string }> }
) {
  try {
    const { id, node, storage } = await ctx.params

    // Only someone who may pull into this storage needs its tags.
    const denied = await checkPermission(PERMISSIONS.STORAGE_UPLOAD, "storage", buildStorageResourceId(id, storage))
    if (denied) return denied

    // The node reaches any registry host it is given, from the provider
    // network: a vDC tenant never has it do so.
    const iaasDenied = await denyIaasTenant()
    if (iaasDenied) return iaasDenied

    const reference = (new URL(req.url).searchParams.get("reference") || "").trim()
    if (!isOciRepository(reference)) {
      return NextResponse.json(
        { error: "reference must be an OCI repository such as nginx, library/nginx or registry.example.com:5000/team/app, without a tag" },
        { status: 400 }
      )
    }

    const conn = await getConnectionById(id)
    const tags = await queryOciRepoTags(conn, node, reference)

    return NextResponse.json({ data: tags })
  } catch (e: any) {
    console.error("Error querying OCI repository tags:", e)
    const status = [403, 501, 502].includes(e?.statusCode) ? e.statusCode : 500
    return NextResponse.json({ error: e?.message || String(e) }, { status })
  }
}

export const GET = withPublicApiGuard("storage-oci-tags", getHandler)
