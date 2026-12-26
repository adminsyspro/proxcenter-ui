import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { requireProviderTenant } from "@/lib/tenant"
import { limitOpenNics, listOpenNics, type NicTarget } from "@/lib/vdc/openNics"

export const runtime = "nodejs"

const MAX_NICS = 1000

function readTargets(body: any): NicTarget[] | null {
  const nics = body?.nics
  if (!Array.isArray(nics) || nics.length === 0 || nics.length > MAX_NICS) return null
  const valid = nics.every(n =>
    typeof n?.connectionId === "string" && n.connectionId !== "" && Number.isInteger(n.vmid) && /^net\d+$/.test(String(n.nic)))
  return valid ? nics.map(({ connectionId, vmid, nic }) => ({ connectionId, vmid, nic })) : null
}

function fail(e: any): NextResponse {
  console.error("[open-nics] error:", e)
  return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
}

// GET /api/v1/admin/vdcs/open-nics
// NICs of vDC guests plugged into every VLAN of a bridge. Reads the clusters.
export async function GET() {
  try {
    const refused = await requireProviderTenant() ?? await checkPermission(PERMISSIONS.ADMIN_SETTINGS_VIEW)
    if (refused) return refused
    return NextResponse.json({ data: await listOpenNics() })
  } catch (e: any) {
    return fail(e)
  }
}

// POST /api/v1/admin/vdcs/open-nics { nics: [{ connectionId, vmid, nic }] }
// Limits the chosen NICs to the native VLAN of their bridge.
async function handlePost(req: Request) {
  try {
    const refused = await requireProviderTenant() ?? await checkPermission(PERMISSIONS.ADMIN_SETTINGS_VDCS)
    if (refused) return refused

    const targets = readTargets(await req.json().catch(() => null))
    if (!targets) return NextResponse.json({ error: `nics must list 1 to ${MAX_NICS} interfaces` }, { status: 400 })

    const result = await limitOpenNics(targets)
    await audit({
      action: "update",
      category: "security",
      resourceType: "vdc",
      details: { operation: "limit-open-nics", nics: targets, ...result },
      status: result.failed.length > 0 ? "warning" : "success",
    })
    return NextResponse.json({ data: result })
  } catch (e: any) {
    return fail(e)
  }
}

export const POST = withAudit({ category: "admin", resourceType: "vdc" }, handlePost)
