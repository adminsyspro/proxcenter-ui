/**
 * Secure notes (issue #1596): a block may only be written when it is sealed
 * with the key the caller's tenant uses NOW. A browser that unlocked before
 * a passphrase change (or a reset) still holds the earlier key; without this
 * check it would go on writing notes that the people the change was meant
 * to keep out can read. The fingerprint in the block's header is enough to
 * tell, no secret is involved.
 */
import { NextResponse } from "next/server"

import { getCurrentTenantId } from "@/lib/tenant"

import { parseSecureBlock } from "./block"
import { getSecureNotesKey } from "./keyStore"

export async function sealedWithCurrentKey(block: string): Promise<boolean> {
  const fingerprint = parseSecureBlock(block)?.fingerprint
  if (!fingerprint) return false
  const key = await getSecureNotesKey(await getCurrentTenantId())
  return key?.proofHash.slice(0, 16) === fingerprint
}

/** 409, told apart from an edit conflict by its error: the browser asks for the passphrase again. */
export function keyChangedResponse(): NextResponse {
  return NextResponse.json({ error: "key_changed" }, { status: 409 })
}
