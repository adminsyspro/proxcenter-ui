import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { getPrincipal } from "@/lib/auth/principal"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { keyChangedResponse } from "@/lib/secureNotes/currentKey"
import {
  changeSecureNotesKey,
  createSecureNotesKey,
  deleteSecureNotesKey,
  getSecureNotesKey,
  parseKeyChange,
  parseKeyInput,
} from "@/lib/secureNotes/keyStore"
import { getCurrentTenantId } from "@/lib/tenant"

export const runtime = "nodejs"

/**
 * Secure notes key of the caller's tenant (issue #1596).
 *
 * The passphrase never comes here. The browser derives the key and sends,
 * once, the salt, the iteration count and the hash of a proof; every
 * browser of the tenant then checks a typed passphrase against that hash.
 *
 * Two ways to replace it, both under admin.settings:
 *   PUT     the passphrase is known: the browser sends the new key and the
 *           earlier keys wrapped with it, so every note stays readable
 *   DELETE  the passphrase is lost: the tenant starts again, and the notes
 *           already written keep needing the passphrase they were written with
 *
 * Sessions only: an API token has no passphrase to type.
 */

async function sessionUser(): Promise<{ userId: string } | NextResponse> {
  const result = await getPrincipal()
  if (!result.ok || !result.principal) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  if (result.principal.kind !== "session" || !result.principal.userId) {
    return NextResponse.json({ error: "session_only" }, { status: 403 })
  }
  return { userId: result.principal.userId }
}

/**
 * GET: whether the tenant has a key, and what a browser needs to check a
 * passphrase and open the notes written under an earlier one.
 */
export async function GET() {
  const who = await sessionUser()
  if (who instanceof NextResponse) return who
  const denied = await checkPermission(PERMISSIONS.VM_NOTES_SECURE)
  if (denied) return denied

  const tenantId = await getCurrentTenantId()
  const key = await getSecureNotesKey(tenantId)
  const canReset = !(await checkPermission(PERMISSIONS.ADMIN_SETTINGS))

  return NextResponse.json({ data: key ? { configured: true, ...key, canReset } : { configured: false, canReset } })
}

/** POST: the tenant's first key. Never replaces one (409). */
async function postHandler(req: Request) {
  const who = await sessionUser()
  if (who instanceof NextResponse) return who
  const denied = await checkPermission(PERMISSIONS.VM_NOTES_SECURE)
  if (denied) return denied

  const key = parseKeyInput(await req.json().catch(() => null))
  if (!key) return NextResponse.json({ error: "invalid_key" }, { status: 400 })

  const tenantId = await getCurrentTenantId()
  if ((await createSecureNotesKey(tenantId, key, who.userId)) === "exists") {
    return NextResponse.json({ error: "key_exists" }, { status: 409 })
  }

  // Explicit row, so the wrapper never stores the request body (proof hash).
  await audit({
    action: "create",
    category: "security",
    resourceType: "secure_notes_key",
    resourceId: tenantId,
    details: { iterations: key.iterations },
  })
  return NextResponse.json({ data: { configured: true } }, { status: 201 })
}

/**
 * PUT: change the passphrase. The body proves the current one (proofSecret,
 * hashed and compared here) and the write is conditional on it, so two
 * changes at once cannot both land (409).
 */
async function putHandler(req: Request) {
  const who = await sessionUser()
  if (who instanceof NextResponse) return who
  const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS)
  if (denied) return denied

  const change = parseKeyChange(await req.json().catch(() => null))
  if (!change) return NextResponse.json({ error: "invalid_key" }, { status: 400 })

  const tenantId = await getCurrentTenantId()
  const outcome = await changeSecureNotesKey(tenantId, change)
  if (outcome === "no_key") return NextResponse.json({ error: "no_key" }, { status: 404 })
  if (outcome === "stale") return keyChangedResponse()

  // Explicit row: the wrapper would store the request body.
  await audit({
    action: "update",
    category: "security",
    resourceType: "secure_notes_key",
    resourceId: tenantId,
    details: { iterations: change.key.iterations, previousKeys: change.previousKeys.length },
  })
  return NextResponse.json({ data: { configured: true } })
}

/**
 * DELETE: forget the tenant's key and the earlier ones (passphrase lost).
 * Notes already sealed stay readable with the passphrase they were written
 * with only.
 */
async function deleteHandler() {
  const who = await sessionUser()
  if (who instanceof NextResponse) return who
  const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS)
  if (denied) return denied

  const tenantId = await getCurrentTenantId()
  if (!(await deleteSecureNotesKey(tenantId))) return NextResponse.json({ error: "no_key" }, { status: 404 })

  await audit({ action: "delete", category: "security", resourceType: "secure_notes_key", resourceId: tenantId })
  return NextResponse.json({ data: { configured: false } })
}

export const POST = withAudit({ category: "security", resourceType: "secure_notes_key" }, postHandler)
export const PUT = withAudit({ category: "security", resourceType: "secure_notes_key" }, putHandler)
export const DELETE = withAudit({ category: "security", resourceType: "secure_notes_key" }, deleteHandler)
