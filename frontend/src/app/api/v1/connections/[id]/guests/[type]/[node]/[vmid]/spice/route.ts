// .../spice/route.ts
import { NextResponse } from "next/server"

import { licenseExcludedResponse } from "@/lib/api/response"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { readMultiUse } from "@/lib/console/session"
import { openSpiceSession } from "@/lib/console/open"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

async function handlePost(
  _req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  const { id, type, node, vmid } = await ctx.params

  // SPICE is QEMU-only; LXC has no SPICE server.
  if (type !== "qemu") {
    return NextResponse.json(
      { error: "SPICE is only available for QEMU virtual machines" },
      { status: 400 }
    )
  }

  const resourceId = buildVmResourceId(id, node, type, vmid)
  const denied = await checkPermission(PERMISSIONS.VM_CONSOLE, "vm", resourceId)
  if (denied) return denied

  const conn = await getConnectionById(id)
  if (!conn) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 })
  }

  // A vDC session must not open a console on a guest outside its pools.
  const scopeDenied = await guardSessionGuest({ connectionId: id, conn, type, node, vmid })
  if (scopeDenied) return scopeDenied

  try {
    const session = await openSpiceSession(conn, { node, vmid })

    return NextResponse.json({
      data: {
        sessionId: session.sessionId,
        wsUrl: session.wsUrl,
        password: session.password,
      },
    })
  } catch (e: any) {
    console.error("[spice] Error:", e?.message)
    return licenseExcludedResponse(e) ?? NextResponse.json(
      { error: e?.message || "Failed to create SPICE session" },
      { status: 500 }
    )
  }
}

// Server-only helper for /api/internal/spice/consume. Multi-read within
// the TTL so spice-html5's per-channel WebSockets all resolve the same
// upstream params.
export function consumeSpiceSession(sessionId: string) {
  return readMultiUse(sessionId)
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid", action: "console.open" }, handlePost)
