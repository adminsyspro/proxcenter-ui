import { NextResponse, after } from "next/server"
import { licenseExcludedResponse } from "@/lib/api/response"

import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { moveDiskSchema } from "@/lib/schemas"
import { getCurrentTenantId } from "@/lib/tenant"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { writableStoragesFor, readOnlyLibraryError } from "@/lib/vdc/scope"
import { resolveVdcForTenant, checkAndReserveVdcQuota } from "@/lib/vdc/quota"
import { releaseWhenTaskStops } from '@/lib/gpu/vdcPending'
import { parseDriveString, parsePveSizeToMb, stampDriveQos, type DriveQosCaps } from "@/lib/vdc/drives"
import { waitForTask } from "@/lib/proxmox/tasks"
import { guardSessionGuest } from "@/lib/vdc/guestGuard"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { quotaUnverifiableResponse } from "@/lib/vdc/quotaHttp"

export const runtime = "nodejs"

// POST /api/v1/connections/{id}/guests/{type}/{node}/{vmid}/disk/move
// Déplace un disque vers un autre stockage
async function handler(
  req: Request,
  ctx: { params: Promise<{ id: string; type: string; node: string; vmid: string }> }
) {
  // The storage this move draws on the vDC quota, held until its task ends.
  let releaseQuota = () => {}
  try {
    const { id, type, node, vmid } = await ctx.params

    const resourceId = buildVmResourceId(id, node, type, vmid)
    const denied = await checkPermission(PERMISSIONS.VM_CONFIG_HARDWARE, "vm", resourceId)

    if (denied) return denied

    const rawBody = await req.json()
    const parseResult = moveDiskSchema.safeParse(rawBody)

    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: parseResult.error.flatten() },
        { status: 400 }
      )
    }

    const { disk, storage, deleteSource, format } = parseResult.data

    const conn = await getConnectionById(id)

    // The guest itself must be inside the tenant's pools before its storage
    // and quota are judged.
    const scopeDenied = await guardSessionGuest({ connectionId: id, conn, type, node, vmid })
    if (scopeDenied) return scopeDenied

    const resourceTypePve = type === 'lxc' ? 'lxc' : 'qemu'

    // roadmap#193: PVE starts the task, then fails it with "cannot move TPM
    // state while VM is running". Said here instead, before any task exists.
    if (resourceTypePve === 'qemu' && /^tpmstate\d+$/.test(disk)) {
      const current = await pveFetch<{ status?: string } | null>(
        conn, `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/status/current`)
      if (current?.status === 'running') {
        return NextResponse.json(
          { error: 'The TPM state cannot be moved while the VM is running. Shut the VM down, then move it.', code: 'TPM_MOVE_WHILE_RUNNING' },
          { status: 409 },
        )
      }
    }

    // vDC guard (spec §5.3 / §6): target storage must be in scope, the node
    // must be authorised for the tenant's vDC, and a move onto a policied
    // storage is metered against that tier's quota. Provider tenants take
    // none of this (infra.kind stays "provider", the block below is a no-op).
    const tenantId = await getCurrentTenantId()
    const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
    let stampCaps: DriveQosCaps | undefined
    if (infra.kind === 'iaas') {
      const scope = infra.vdcScope
      if (!scope) return NextResponse.json({ error: 'Tenant vDC scope not resolved' }, { status: 403 })
      // Move target: a write, so a read-only ISO library (#894) is refused.
      const allowed = writableStoragesFor(scope, id)
      if (!allowed.has(storage)) {
        const visible = scope.storagesByConnection.get(id)?.has(storage)
        return NextResponse.json(
          { error: visible ? readOnlyLibraryError(storage) : `Storage "${storage}" is not authorised for this tenant.` }, { status: 403 })
      }
      let vdcInfo
      try {
        vdcInfo = await resolveVdcForTenant(tenantId, id, node)
      } catch (e: any) {
        if (e?.message === 'NODE_NOT_AUTHORIZED') {
          return NextResponse.json({ error: 'This node is not authorized for your vDC' }, { status: 403 })
        }
        throw e
      }
      // Size of the moved disk, read from the live config's size= option: PVE
      // moves the disk the guest runs with, whatever change waits on it.
      const cfg = await pveFetch<any>(conn, `/nodes/${encodeURIComponent(node)}/${resourceTypePve}/${encodeURIComponent(vmid)}/config?current=1`)
      const parsed = parseDriveString(String(cfg?.[disk] ?? ''))
      const sizeOpt = parsed.ok === false ? undefined : parsed.drive.opts.find(([k]) => k === 'size')?.[1]
      const diskMb = sizeOpt ? parsePveSizeToMb(sizeOpt) : 0
      if (vdcInfo && diskMb > 0) {
        const quotaCheck = await checkAndReserveVdcQuota(id, vdcInfo.poolName, vdcInfo.quota, {
          type: 'resize',
          addStorageMb: deleteSource ? 0 : diskMb,
          addStorageMbByStorage: { [storage]: diskMb },
        }, vdcInfo.storagePolicies, node, vmid)
        releaseQuota = quotaCheck.release
        if (!quotaCheck.allowed) {
          return NextResponse.json({ error: 'Quota exceeded', violations: quotaCheck.violations }, { status: 409 })
        }
      }
      stampCaps = scope.storagePoliciesByConnection.get(id)?.get(storage)
    }

    // Construire les paramètres
    // #1402: PVE names the volume "disk" for a VM (move_disk) and "volume" for
    // a container (move_volume), whose schema refuses any other property
    // ("disk ... not defined in schema"), a format included.
    const moveParams: Record<string, any> = resourceTypePve === 'qemu'
      ? { disk, storage }
      : { volume: disk, storage }

    if (deleteSource) {
      moveParams.delete = 1
    }

    if (format && resourceTypePve === 'qemu') {
      moveParams.format = format
    }

    // Appeler l'API Proxmox
    const endpoint = resourceTypePve === 'qemu'
      ? `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/move_disk`
      : `/nodes/${encodeURIComponent(node)}/lxc/${encodeURIComponent(vmid)}/move_volume`

    const result = await pveFetch<string>(
      conn,
      endpoint,
      {
        method: 'POST',
        body: new URLSearchParams(
          Object.entries(moveParams).map(([k, v]) => [k, String(v)])
        ).toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    )

    if (result) {
      const release = releaseQuota
      releaseQuota = () => void releaseWhenTaskStops(conn, String(result), node, release).catch(() => undefined)
    }

    // Post-move storage-tier QoS restamp (qemu only): PVE preserves the
    // OLD storage's options across a move, so a disk landing on a policied
    // storage must be re-stamped with the TARGET tier's caps once the move
    // task completes.
    if (stampCaps && resourceTypePve === 'qemu') {
      const moveUpid = String(result || '')
      const cfgPath = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/config`
      const capsForStamp = stampCaps
      after(async () => {
        try {
          if (moveUpid) await waitForTask(conn, node, moveUpid)
          const cfg = await pveFetch<any>(conn, cfgPath)
          const current = String(cfg?.[disk] ?? '')
          const stamped = stampDriveQos(current, capsForStamp)
          if (stamped !== current && current) {
            await pveFetch<any>(conn, cfgPath, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ [disk]: stamped }).toString(),
            })
          }
        } catch (err: any) {
          console.error(`[move-qos-stamp] failed for vmid=${vmid} disk=${disk}: ${err?.message ?? err}`)
        }
      })
    }

    // Audit
    const { audit } = await import("@/lib/audit")

    await audit({
      action: "update",
      category: type === 'lxc' ? 'containers' : 'vms',
      resourceType: type,
      resourceId: vmid,
      details: { node, connectionId: id, disk, targetStorage: storage },
    })

    return NextResponse.json({
      success: true,
      data: result,
      message: `Move of disk ${disk} to ${storage} started`
    })
  } catch (e: any) {
    const unverifiable = quotaUnverifiableResponse(e)
    if (unverifiable) return unverifiable
    const excluded = licenseExcludedResponse(e)
    if (excluded) return excluded
    console.error('Error moving disk:', e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseQuota()
  }
}

export const POST = withAudit({ category: "vms", resourceType: "guest", resourceTypeParam: "type", resourceParam: "vmid" }, withPublicApiGuard("vm-disk-move", handler))
