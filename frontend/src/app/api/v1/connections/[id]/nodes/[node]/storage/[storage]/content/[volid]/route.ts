import { NextResponse } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { buildStorageResourceId, checkPermission, PERMISSIONS } from "@/lib/rbac"
import { guardTenantStorageWrite, loadTenantSlugs, resolveUploadOwner } from "@/lib/vdc/scope"
import { getTenantInfrastructureScope, maskingScope } from "@/lib/tenant/infraScope"
import { getCurrentTenantId } from "@/lib/tenant"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { pveErrorText } from "@/lib/sdn/errors"

export const runtime = "nodejs"

// Content types where we enforce filename-prefix ownership for tenants —
// kept in sync with the listing route so a tenant can't delete a sibling
// tenant's ISO/import even by guessing the volid.
const TENANT_FILTERED_CONTENT = new Set(['iso', 'import'])

// Seconds PVE waits for its deletion task before answering (its `delay`, 1 to
// 30). A deletion usually ends in 1 to 2 s; the bound keeps the route well
// under the 60 s of the reverse proxy and one pveproxy worker held at most this long.
const DELETE_TASK_WAIT_S = 20

// DELETE /api/v1/connections/{id}/nodes/{node}/storage/{storage}/content/{volid}
// Delete a volume from Proxmox storage
async function deleteHandler(
  _req: Request,
  ctx: { params: Promise<{ id: string; node: string; storage: string; volid: string }> }
) {
  try {
    const { id, node, storage, volid } = await ctx.params

    // Judged on the storage itself (issue #921).
    const denied = await checkPermission(PERMISSIONS.STORAGE_DELETE, "storage", buildStorageResourceId(id, storage))
    if (denied) return denied

    // Next already decoded the segment once (%2F included): this is the full
    // volid (storage:path) as Proxmox names it. Decoding it again would turn
    // a file named "a%20b.iso" into "a b.iso", and fail on a bare "%".
    const decodedVolid = volid
    // Volid format is "<storage>:<contentType>/<filename>".
    const volidMatch = /^[^:]+:([^/]+)\/(.+)$/.exec(decodedVolid)
    const itemContent = volidMatch?.[1] || ''
    const filename = volidMatch?.[2] || ''

    // The guard needs the target filename: on an ISO library that allows
    // uploads a tenant may only delete its own `custom-<slug>-*` files (#894).
    const storageBlock = await guardTenantStorageWrite(id, storage, { filename })
    if (storageBlock) return storageBlock

    const conn = await getConnectionById(id)

    // Tenant-ownership guard for the controlled content types: refuse delete
    // on iso/import volumes whose filename doesn't match
    // `custom-<tenantSlug>-*`. Super admins (scope===null) skip this.
    const tenantId = await getCurrentTenantId()
    // provider + msp own the full cluster (maskingScope null → no prefix guard);
    // iaas tenants keep the per-tenant filename-ownership check below.
    const scope = maskingScope(await getTenantInfrastructureScope(tenantId))
    if (scope) {
      if (TENANT_FILTERED_CONTENT.has(itemContent)) {
        // Longest-slug ownership: `custom-acme-prod-x` is acme-prod's, not acme's.
        const { mine, all } = await loadTenantSlugs(tenantId)
        const owner = resolveUploadOwner(filename, all)
        if (owner.kind !== 'tenant' || owner.slug !== mine) {
          return NextResponse.json({ error: "Volume not accessible" }, { status: 403 })
        }
      }
    }

    // PVE deletes in a background task (imgdel) and answers its UPID at once:
    // without `delay` a failed deletion (a PBS token without Datastore.Modify,
    // a protected backup) came back as a success (#1495). With it PVE waits
    // for the task, returns null when it ended well and throws its error
    // otherwise; a UPID still means the task outlived the wait.
    const upid = await pveFetch<string | null>(
      conn,
      `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content/${encodeURIComponent(decodedVolid)}?delay=${DELETE_TASK_WAIT_S}`,
      { method: "DELETE" },
      { timeoutMs: (DELETE_TASK_WAIT_S + 10) * 1000 }
    )
    const pending = typeof upid === "string" && upid.length > 0

    const { audit } = await import("@/lib/audit")
    await audit({
      action: "delete" as any,
      category: "storage",
      resourceType: "storage",
      resourceId: storage,
      details: { node, connectionId: id, volid: decodedVolid, ...(pending ? { upid } : {}) },
    })

    return NextResponse.json(pending ? { success: true, pending: true, upid } : { success: true })
  } catch (e: any) {
    console.error("Error deleting storage content:", e)
    // Proxmox's own sentence (a failed deletion task included), not the raw `PVE 500 <path>: <json>`.
    return NextResponse.json({ error: pveErrorText(e) }, { status: 500 })
  }
}

export const DELETE = withAudit({ category: "storage", resourceType: "content", resourceParam: "volid" }, withPublicApiGuard("storage-content-delete", deleteHandler))
