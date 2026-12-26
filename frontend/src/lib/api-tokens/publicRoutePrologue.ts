// Shared prologue of the three hand-written public endpoints (metrics,
// backups, health): the three handlers are otherwise near-identical, and
// three copies of the same branch is exactly the duplication Sonar's 3%
// new-code gate flags — so this lives ONCE.
//
// A session (or anonymous) caller is not a token: it is gated by the
// endpoint's OWN RBAC permission (metrics/health -> PERMISSIONS.NODE_VIEW,
// backups -> PERMISSIONS.BACKUP_VIEW), which is what keeps every endpoint
// usable from the UI (spec section 8, Task 19 contract assertion (a)). A
// token caller skips straight to the fleet view: withPublicApiGuard
// (routeGuard.ts) already ran getPrincipal's anyOf scope check for the
// route's allowlist entry before the handler was invoked, so a token that
// reaches here already cleared the route-level gate. Any per-FAMILY
// filtering below that (metrics only) is the handler's own business, not
// this prologue's.
import { NextResponse } from "next/server"

import { checkPermission, getCurrentRbacInfraScope } from "@/lib/rbac"
import type { Principal } from "@/lib/auth/principal"
import { buildFleetBackupFreshness, type FleetBackupFreshness } from "@/lib/backups/freshness"

import { loadPublicFleetView, type PublicFleetView } from "./publicData"

// Both sides name `response` and `view`, so a caller that tests `ok` compiles
// with strict null checks (the union narrows) and without them (it does not).
export type PublicViewResult =
  | { ok: true; response?: undefined; view: PublicFleetView }
  | { ok: false; response: Response; view?: undefined }

/**
 * Resolves the fleet view for one of the three public endpoints, applying
 * `sessionPermission` via `checkPermission` ONLY for a non-token caller. The
 * view is the whole tenant's, so a session needs that permission on all of it:
 * a grant on one guest or one node does not open the others.
 */
export async function loadPublicView(
  principal: Principal | undefined,
  sessionPermission: string,
): Promise<PublicViewResult> {
  if (!principal || principal.kind !== "token") {
    const denied = await checkPermission(sessionPermission)
    if (denied) return { ok: false, response: denied }
    if ((await getCurrentRbacInfraScope(sessionPermission)) !== null) {
      const error = `Permission denied: ${sessionPermission} on the whole infrastructure is required`
      return { ok: false, response: NextResponse.json({ error }, { status: 403 }) }
    }
  }
  const view = await loadPublicFleetView(principal)
  return { ok: true, view }
}

/**
 * Projects a fleet view's guests into `buildFleetBackupFreshness`'s input
 * shape and runs the aggregation. Shared by `/metrics` (only when the
 * backup family is allowed — a real saving, since this walks every visible
 * PBS connection, not a cosmetic one) and `/backups` (always).
 */
export async function loadBackupFreshnessForView(view: PublicFleetView): Promise<FleetBackupFreshness> {
  return buildFleetBackupFreshness({
    tenantId: view.tenantId,
    visibleConnectionIds: view.visible,
    guests: view.guests.map(guest => ({
      connId: guest.connId,
      connectionName: guest.connectionName,
      vmid: guest.vmid,
      type: guest.type,
    })),
    // D12: a scrape must never block on a cold PBS cache.
    nonBlocking: true,
  })
}
