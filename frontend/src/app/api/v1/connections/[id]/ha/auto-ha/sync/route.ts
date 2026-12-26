import { NextResponse } from "next/server"

import { getSetting } from "@/lib/db/settings"
import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById, isConnectionNotFoundError } from "@/lib/connections/getConnection"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"
import { nicsHeld } from "@/lib/vdc/nicHold"

export const runtime = "nodejs"

async function postHandler(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  try {
    const { id } = await ctx.params
    // The settings cover the whole connection: node.manage on it, for a
    // token and a session alike (a node-scoped holder does not qualify).
    const denied = await checkPermission(PERMISSIONS.NODE_MANAGE, "connection", id)
    if (denied) return denied

    // Before the settings are read: their row names no owner.
    const conn = await getConnectionById(id)

    // Read Auto-HA settings
    const settings = await getSetting<any>(`auto_ha:${id}`)

    if (!settings?.enabled) {
      return NextResponse.json({ error: "Auto-HA is not enabled for this connection" }, { status: 400 })
    }

    // Fetch all cluster resources and current HA resources in parallel
    const [resources, haResources] = await Promise.all([
      pveFetch<any[]>(conn, "/cluster/resources"),
      pveFetch<any[]>(conn, "/cluster/ha/resources").catch(() => []),
    ])

    // Build set of existing HA sids
    const existingHa = new Set((haResources || []).map((r: any) => r.sid))

    // Filter to VMs/CTs, exclude templates
    const guests = (resources || []).filter(
      (r: any) => (r.type === "qemu" || r.type === "lxc") && r.template !== 1
    )

    let added = 0
    let skipped = 0
    const errors: string[] = []

    for (const g of guests) {
      const sid = `${g.type === "lxc" ? "ct" : "vm"}:${g.vmid}`

      if (existingHa.has(sid)) {
        skipped++
        continue
      }

      if (nicsHeld(id, g.vmid)) {
        errors.push(`${sid}: its network interfaces are not limited to its vDC yet`)
        continue
      }

      try {
        const params = new URLSearchParams()
        params.append("sid", sid)
        params.append("state", settings.state || "started")
        if (settings.group) params.append("group", settings.group)
        if (settings.max_restart !== undefined) params.append("max_restart", String(settings.max_restart))
        if (settings.max_relocate !== undefined) params.append("max_relocate", String(settings.max_relocate))
        if (settings.comment) params.append("comment", settings.comment)

        await pveFetch<any>(conn, "/cluster/ha/resources", {
          method: "POST",
          body: params.toString(),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        })

        added++
      } catch (e: any) {
        errors.push(`${sid}: ${e?.message || String(e)}`)
      }

      // Small delay between calls to avoid overwhelming PVE HA manager
      if (added > 0) await new Promise(r => setTimeout(r, 200))
    }

    return NextResponse.json({ data: { added, skipped, errors } })
  } catch (e: any) {
    if (isConnectionNotFoundError(e)) return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const POST = withAudit({ category: "ha", resourceType: "ha_auto_ha", resourceParam: "id", action: "sync" }, withPublicApiGuard("ha-auto-sync", postHandler))
