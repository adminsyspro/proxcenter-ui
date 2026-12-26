import { getActingUser } from "@/lib/auth/actingUser"
import { getCurrentGuestRowCheck, PERMISSIONS } from "@/lib/rbac"

type DeploymentRow = { connectionId: string; node: string; vmid: number; config?: unknown }

/** Account that asked for the deployment, kept in its config since the record has no column for it. */
function requestedBy(row: DeploymentRow): string | null {
  const id = (row.config as { requestedBy?: unknown } | null)?.requestedBy

  return typeof id === "string" && id ? id : null
}

/**
 * Which deployment records the caller may read: those of the guests its grants
 * show, and the ones it asked for itself, whose guest may not exist yet.
 */
export async function deploymentCheck(): Promise<(row: DeploymentRow) => boolean> {
  const visible = await getCurrentGuestRowCheck(PERMISSIONS.VM_VIEW)
  const userId = (await getActingUser())?.id ?? null

  return row =>
    visible({ connId: row.connectionId, node: row.node, vmid: row.vmid }) || (userId !== null && requestedBy(row) === userId)
}
