/**
 * Secure notes (issue #1596): who may read or write the encrypted block of
 * a guest. A SESSION holding vm.notes.secure on that guest. An API token
 * never does, whatever its scopes: it has no passphrase, and a token that
 * could overwrite the block would only be able to destroy it.
 */
import { NextResponse } from "next/server"

import { getPrincipal } from "@/lib/auth/principal"
import { checkPermission, PERMISSIONS, type RbacResourceType } from "@/lib/rbac"

export async function secureNotesAllowed(resourceId: string, resourceType: RbacResourceType = "vm"): Promise<boolean> {
  const result = await getPrincipal()
  if (!result.ok || result.principal?.kind !== "session") return false
  return !(await checkPermission(PERMISSIONS.VM_NOTES_SECURE, resourceType, resourceId))
}

export function secureNotesDenied(): NextResponse {
  return NextResponse.json({ error: `Permission denied: ${PERMISSIONS.VM_NOTES_SECURE}` }, { status: 403 })
}
