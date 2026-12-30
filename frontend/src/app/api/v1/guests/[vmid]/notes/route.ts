import { NextResponse } from "next/server"

import { pveFetch, PveApplicationError } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { secureNotesAllowed, secureNotesDenied } from "@/lib/secureNotes/access"
import { joinSecureBlock, looksLikeSecureBlock, parseSecureBlock, PVE_DESCRIPTION_MAX, splitSecureBlock } from "@/lib/secureNotes/block"
import { keyChangedResponse, sealedWithCurrentKey } from "@/lib/secureNotes/currentKey"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { guardSessionGuest, parseGuestKey, type GuestTarget } from "@/lib/vdc/guestGuard"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

type Params = {
  vmid: string // Format: connId:type:node:vmid
}

/** Every segment encoded: the validated key cannot reshape the PVE path. */
const configPath = ({ type, node, vmid }: GuestTarget) =>
  `/nodes/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}/config`

/*
 * Secure notes (issue #1596): the encrypted block a description may carry
 * (lib/secureNotes/block.ts) goes only to a session holding vm.notes.secure
 * on the guest (lib/secureNotes/access.ts). Everyone else, API tokens
 * included, gets the public notes with the block taken out.
 */

/** PVE refuses a write whose digest no longer matches the config on disk. */
const isDigestConflict = (e: unknown) =>
  e instanceof PveApplicationError && /detected modified configuration/i.test(e.message)

/**
 * GET /api/v1/guests/[vmid]/notes
 * Récupère les notes (description) d'une VM depuis Proxmox
 */
async function getHandler(
  req: Request,
  ctx: { params: Promise<Params> }
) {
  try {
    const params = await ctx.params
    const key = parseGuestKey(params.vmid)
    if (!key.ok) return key.response
    const { connId, type, node, vmid } = key

    // RBAC: vm.view, checked BEFORE the connection is resolved. That
    // resolution decrypts the Proxmox API token, so it must never run for a
    // caller who has no right to this guest.
    const denied = await checkPermission(
      PERMISSIONS.VM_VIEW,
      "vm",
      buildVmResourceId(connId, node, type, vmid)
    )

    if (denied) return denied

    // Use the shared resolver so tenants can reach connections they only
    // access via vDC assignment (not only the ones they own).
    let conn
    try {
      conn = await getConnectionById(connId)
    } catch {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    const scopeDenied = await guardSessionGuest({ connectionId: connId, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    const config = await pveFetch<any>(conn, configPath(key))

    const { content, block } = splitSecureBlock(config?.description || '')
    const secureAllowed = await secureNotesAllowed(buildVmResourceId(connId, node, type, vmid))

    return NextResponse.json({
      data: {
        content,
        hasSecret: block !== null,
        secret: secureAllowed ? block : null,
        secureAllowed,
      }
    })
  } catch (e: any) {
    console.error("Get notes error:", e)
    
return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

/**
 * PUT /api/v1/guests/[vmid]/notes
 * Met à jour les notes (description) d'une VM dans Proxmox
 * Body: { content?: string, secret?: string | null }, at least one of them
 *   content absent the public notes on the guest are kept
 *   secret absent  the secure block already on the guest is kept
 *   secret string  a new secure block (vm.notes.secure, session only), sealed
 *                  with the tenant's current key, else 409 key_changed
 *   secret null    the secure block is removed (same rights)
 * The write carries the digest of the config read here, so an edit made
 * meanwhile (in Proxmox or another tab) is refused rather than lost.
 */
async function putHandler(
  req: Request,
  ctx: { params: Promise<Params> }
) {
  try {
    const params = await ctx.params
    const key = parseGuestKey(params.vmid)
    if (!key.ok) return key.response
    const { connId, type, node, vmid } = key

    // RBAC: vm.config. This writes the guest's description on Proxmox.
    // Checked before the body is read and before the connection is resolved.
    const denied = await checkPermission(
      PERMISSIONS.VM_CONFIG,
      "vm",
      buildVmResourceId(connId, node, type, vmid)
    )

    if (denied) return denied

    const body = await req.json()

    const { content, secret } = body

    // content may be left out when only the secure block changes: the public
    // notes then stay as they are on Proxmox, a concurrent edit included.
    if (content === undefined ? secret === undefined : typeof content !== 'string') {
      return NextResponse.json({ error: "Content must be a string" }, { status: 400 })
    }
    if (content !== undefined && looksLikeSecureBlock(content)) {
      return NextResponse.json({ error: "Public notes cannot carry a secure block" }, { status: 400 })
    }
    if (secret !== undefined && secret !== null && (typeof secret !== 'string' || !parseSecureBlock(secret))) {
      return NextResponse.json({ error: "Invalid secure block" }, { status: 400 })
    }
    if (secret !== undefined && !(await secureNotesAllowed(buildVmResourceId(connId, node, type, vmid)))) {
      return secureNotesDenied()
    }
    // A browser unlocked before a passphrase change still seals with the earlier key.
    if (typeof secret === 'string' && !(await sealedWithCurrentKey(secret))) {
      return keyChangedResponse()
    }

    // Use the shared resolver so tenants can reach connections they only
    // access via vDC assignment (not only the ones they own).
    let conn
    try {
      conn = await getConnectionById(connId)
    } catch {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    }

    const scopeDenied = await guardSessionGuest({ connectionId: connId, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    const current = await pveFetch<any>(conn, configPath(key))
    const onGuest = splitSecureBlock(current?.description || '')
    const description = joinSecureBlock(
      content === undefined ? onGuest.content : content,
      secret === undefined ? onGuest.block : secret
    )

    if (description.length > PVE_DESCRIPTION_MAX) {
      return NextResponse.json(
        { error: "too_long", max: PVE_DESCRIPTION_MAX, length: description.length },
        { status: 400 }
      )
    }

    const formData = new URLSearchParams()

    formData.append('description', description)
    if (typeof current?.digest === 'string' && current.digest) formData.append('digest', current.digest)

    try {
      await pveFetch<any>(conn, configPath(key), {
        method: 'PUT',
        body: formData.toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      })
    } catch (e) {
      if (isDigestConflict(e)) {
        return NextResponse.json({ error: "conflict" }, { status: 409 })
      }
      throw e
    }

    return NextResponse.json({
      data: {
        success: true,
        // The public notes as written: the block is never echoed.
        content: splitSecureBlock(description).content,
      }
    })
  } catch (e: any) {
    console.error("Update notes error:", e)
    
return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const GET = withPublicApiGuard("vm-notes-get", getHandler)
export const PUT = withAudit({ category: "vms", resourceType: "guest", resourceParam: "vmid" }, withPublicApiGuard("vm-notes-update", putHandler))
