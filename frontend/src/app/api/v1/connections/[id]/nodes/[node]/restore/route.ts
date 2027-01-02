import { NextResponse, after } from "next/server"

import { pveFetch } from "@/lib/proxmox/client"
import { findIdentityMismatch } from "@/lib/proxmox/guestIdentity"
import { getConnectionById } from "@/lib/connections/getConnection"
import { refreshCachedGuests } from "@/lib/cache/guestSetRefresh"
import { checkPermission, checkPermissions, buildNodeResourceId, buildVmResourceId, PERMISSIONS } from "@/lib/rbac"
import { syncIpamForVmConfig } from "@/lib/vdc/ipamSync"
import { releaseAllocationsForVm } from "@/lib/vdc/ipam"
import { GUEST_TASK_WAIT } from "@/lib/proxmox/guestTask"
import { beginProvisioning } from "@/lib/vdc/guestProvisioning"
import { haStartsGuest } from "@/lib/proxmox/haRegistration"
import { askProxmox, endAfterFailedTask, holdGuestNics, type EndHold } from "@/lib/vdc/nicHold"
import { waitForTask } from "@/lib/proxmox/tasks"
import { prisma } from "@/lib/db/prisma"
import { getCurrentTenantId, DEFAULT_TENANT_ID } from "@/lib/tenant"
import { resolveVdcForTenant } from "@/lib/vdc/quota"
import { assertVdcPbsAccess, writableStoragesFor, readOnlyLibraryError } from "@/lib/vdc/scope"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { safeLog } from "@/lib/log/sanitize"
import { type DriveQosCaps } from "@/lib/vdc/drives"
import { restampGuestDrives } from "@/lib/vdc/driveGuard"
import { filterRestoredNics } from "@/lib/vdc/nicFirewall"
import { limitGuestNics, nicCorrections } from "@/lib/vdc/nativeVlan"
import { getAllowedNetworksForTenant } from "@/lib/vdc/vnets"
import { stripMacFromNet } from "@/lib/vdc/ipamScan"
import { clearRestoredTags } from "@/lib/backups/restoreTagsCleanup"
import { guestZoneTags, reservedZonePrefix, sameTags, withZoneTags, zoneTagsHold, zoneTagsOf } from "@/lib/microseg/zoneTags"
import { resolveCtRestoreStorage } from "@/lib/backups/ctRestoreStorage"
import { checkTenantGuestScope } from "@/lib/vdc/guestScope"
import { pbsIdentityOf, samePbsServer } from "@/lib/guestFileRestore/pbsPveStorages"
import type { Principal } from "@/lib/auth/principal"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { resolveVisibleConnectionIds } from "@/lib/api-tokens/scope"
import { withAudit } from "@/lib/audit/withAudit"
import { archiveGpuConfig, contingentRefusal, parseArchiveConfig, restoreContingentCheck } from "@/lib/gpu/vdcGuard"
import { holdVdcLock } from "@/lib/gpu/vdcLock"
import { releaseWhenTaskStops, reserveVdcGpus } from "@/lib/gpu/vdcPending"
import { vdcPlacementRefusal } from "@/lib/vdc/placement"
import { guardTenantRestore } from "@/lib/vdc/restoreGuard"
import { cpuRestoreParams, keepGuestCpu, type KeptCpu } from "@/lib/vdc/cpuKeep"

export const runtime = "nodejs"

// POST /api/v1/connections/{id}/nodes/{node}/restore
// Restore a VM or CT from a backup (vzdump/PBS)
async function handler(
  req: Request,
  ctx: { params: Promise<{ id: string; node: string }>; principal?: Principal }
) {
  // GPUs of the restored VM (#672): the vDC lock is held from the contingent
  // check until PVE accepted the restore, then they stay reserved until the
  // VM sits in its pool.
  let releaseGpuLock: (() => void) | null = null
  // Quota of a vDC tenant's restored guest: reserved from the check until the
  // task ends, released here when the restore is not started.
  let releaseQuota: (() => void) | null = null
  let endHold: EndHold | null = null
  try {
    const { id, node } = await ctx.params

    const resourceId = buildNodeResourceId(id, node)
    const denied = await checkPermissions([PERMISSIONS.VM_BACKUP, PERMISSIONS.BACKUP_RESTORE], "node", resourceId)
    if (denied) return denied

    const body = await req.json()
    const {
      vmid,
      archive: archiveDirect,
      storage,
      type = 'qemu',
      bwlimit,
      unique,
      start,
      live,
      name,
      memory,
      cores,
      sockets,
      pbsBackup,
      force,
      allowIdentityMismatch,
      restoreTags,
    } = body

    if (!vmid) {
      return NextResponse.json({ error: "VMID is required" }, { status: 400 })
    }
    if (storage !== undefined && storage !== null && typeof storage !== 'string') {
      return NextResponse.json({ error: "storage must be a string" }, { status: 400 })
    }

    // Tenant scoping. Resolved up-front so every later branch (pbsBackup
    // path, direct-archive path, target storage) goes through the same
    // allow-list. RBAC was already checked above (vm.backup + backup.restore
    // at node-resource granularity); this layer adds the vDC contract.
    const tenantId = await getCurrentTenantId()
    // Object route (design ruling §5): full union — a deep link to another
    // vDC's resource must keep working in any view context.
    const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
    // Non-default tenants still go through the PBS-access + pool-placement
    // blocks below (assertVdcPbsAccess and the vDC pool lookup both handle MSP
    // correctly: MSP gets admin PBS access on owned connections and has no vDC
    // pool). Only the vDC STORAGE-allowlist scoping is iaas-only.
    const isTenant = tenantId !== DEFAULT_TENANT_ID
    let allowedStorages: Set<string> | null = null
    let writableStorages: Set<string> | null = null
    let vdcTenant = false
    let vdc: Awaited<ReturnType<typeof resolveVdcForTenant>> = null
    if (infra.kind === 'iaas') {
      // Verify the target node is in the tenant's vDC. resolveVdcForTenant
      // throws NODE_NOT_AUTHORIZED when the node is outside the allow list;
      // returning null means the tenant has no vDC on this connection at all,
      // which we deny too — restore is not a free tier here.
      let vdcInfo
      try {
        vdcInfo = await resolveVdcForTenant(tenantId, id, node)
      } catch (e: any) {
        if (e?.message === 'NODE_NOT_AUTHORIZED') {
          return NextResponse.json({ error: 'This node is not authorized for your vDC' }, { status: 403 })
        }
        throw e
      }
      if (!vdcInfo) {
        return NextResponse.json({ error: 'No vDC on this connection — restore not allowed' }, { status: 403 })
      }
      vdcTenant = true
      vdc = vdcInfo
      const scope = infra.vdcScope
      if (!scope) {
        // Cannot happen for a non-default tenant after the v1.4.0 scope
        // contract fix (scope is always a VdcScope, possibly empty), but
        // keep a defensive deny so a regression on scope.ts can't reopen
        // the leak silently.
        return NextResponse.json({ error: 'Tenant vDC scope not resolved' }, { status: 403 })
      }
      allowedStorages = scope.storagesByConnection.get(id) ?? new Set<string>()
      // Restored disks are WRITTEN to `storage`: judged on the writable set,
      // so a read-only ISO library (#894) cannot be the restore target.
      writableStorages = writableStoragesFor(scope, id)
    }

    // Storage-tier QoS policies (spec §5.3): resolved eagerly here, ahead of
    // the PVE restore call, and reused by the post-restore restamp block in
    // after() below. Cookies/request context die inside after(), so anything
    // scope-dependent must be captured now.
    let restorePolicies: Map<string, DriveQosCaps> = new Map()
    if (infra.kind === 'iaas' && infra.vdcScope) {
      restorePolicies = new Map(
        [...(infra.vdcScope.storagePoliciesByConnection.get(id) ?? new Map())].map(
          ([s, p]) => [s, { iopsRd: p.iopsRd, iopsWr: p.iopsWr, mbpsRd: p.mbpsRd, mbpsWr: p.mbpsWr }]
        )
      )
    }

    const conn = await getConnectionById(id)

    // A vDC tenant does not choose its host (lib/vdc/placement): the node it
    // restores to must still be able to take the guest, checked before the
    // overwrite below destroys anything.
    if (vdcTenant) {
      const placementDenied = await vdcPlacementRefusal(conn, node)
      if (placementDenied) return placementDenied
    }

    // `force` overwrites the guest already holding this vmid, which destroys
    // it: the caller must be allowed to delete that guest, judged on the node
    // it actually lives on. Fail closed when its existence cannot be checked.
    let overwritten: { node: string; type: string } | null = null
    if (force) {
      let guests: unknown
      try {
        guests = await pveFetch<unknown>(conn, '/cluster/resources?type=vm')
      } catch {
        guests = null
      }
      if (!Array.isArray(guests)) {
        return NextResponse.json({ error: 'Unable to check the guest the restore would overwrite' }, { status: 503 })
      }
      const existing = guests.find(row => String(row?.vmid) === String(vmid))
      if (existing) {
        const existingType = String(existing.type)
        const existingNode = String(existing.node)
        const deleteDenied = await checkPermission(
          PERMISSIONS.VM_DELETE, "vm", buildVmResourceId(id, existingNode, existingType, String(vmid)),
        )
        if (deleteDenied) return deleteDenied
        // A vDC tenant stays inside its own vDC: a vmid of another tenant on
        // the same provider connection is not its to overwrite. No-op for
        // the provider and MSP tenants.
        const scopeDenied = await checkTenantGuestScope(tenantId, conn, id, existingType, existingNode, String(vmid))
        if (scopeDenied) return scopeDenied
        overwritten = { node: existingNode, type: existingType }
      }
    }

    // Resolve the PVE-side volid the way qmrestore expects it. Two paths:
    //
    // 1. The caller already knows the volid (e.g. /storage/.../content
    //    listings on a PVE-configured PBS storage produce them directly).
    //    Pass it as `archive` and we use it as-is.
    //
    // 2. The caller only has PBS-side coordinates (this is what
    //    /api/v1/guests/{vmid}/backups returns, since it queries PBS
    //    directly without going through PVE). Pass them as
    //    `pbsBackup: { pbsId, datastore, namespace, backupPath }` and we
    //    look up the PVE storage that targets this (datastore, namespace)
    //    pair, then compose `<storageName>:<backupPath>`.
    let sourceVerified = false
    let archive: string | null = typeof archiveDirect === 'string' && archiveDirect ? archiveDirect : null
    if (!archive && pbsBackup && typeof pbsBackup === 'object') {
      const { pbsId, datastore, namespace, backupPath } = pbsBackup as {
        pbsId?: string; datastore?: string; namespace?: string; backupPath?: string
      }
      if (!pbsId || !datastore || !backupPath) {
        return NextResponse.json({ error: "pbsBackup requires pbsId, datastore, and backupPath" }, { status: 400 })
      }
      // The PBS source sits in a nested body field the API token guard does
      // not read: an API token reads backups of its perimeter only.
      const principal = ctx.principal
      if (principal?.kind === "token" && !(await resolveVisibleConnectionIds(principal)).has(pbsId)) {
        return NextResponse.json({ error: "Connection not in token scope", connection: pbsId }, { status: 403 })
      }
      // Tenant guard on the PBS source: assertVdcPbsAccess returns admin
      // for the provider, the binding tuples for an authorised tenant,
      // or a 403 Response when the tenant has no vDC on this PBS at all.
      // We then verify the (datastore, namespace) tuple matches one of
      // the tenant's bindings — a tenant who knows or guesses the path
      // of a foreign vDC's backup must not be able to restore it.
      if (isTenant) {
        const access = await assertVdcPbsAccess(pbsId)
        if (access instanceof Response) return access
        if (access.kind === 'tenant') {
          const wantedNs = (namespace || '').trim()
          const ok = access.allowed.some(a => a.datastore === datastore && a.namespace === wantedNs)
          if (!ok) {
            return NextResponse.json({ error: 'PBS backup source is not authorised for this tenant' }, { status: 403 })
          }
          sourceVerified = true
        }
      }
      // Look up the PBS connection to know which server the PVE storage
      // must reach. `server` is compared as written (no DNS), so a storage
      // declared by FQDN and a connection declared by IP only meet through
      // the certificate fingerprint both sides pin (ui#1308).
      const pbsConn = await prisma.connection.findUnique({
        where: { id: pbsId },
        select: { baseUrl: true, fingerprint: true },
      })
      if (!pbsConn?.baseUrl) {
        return NextResponse.json({ error: "PBS connection not found" }, { status: 404 })
      }
      const pbsIdentity = pbsIdentityOf({ baseUrl: pbsConn.baseUrl, fingerprint: pbsConn.fingerprint })

      // List PVE storages on the target node and pick the one whose pbs-
      // type config points at the same server + datastore (and namespace).
      // Its ID is free: it never has to equal the datastore name.
      const nodeStorages = await pveFetch<any[]>(
        conn,
        `/nodes/${encodeURIComponent(node)}/storage?content=backup`
      ).catch(() => [])

      // For each candidate, GET /storage/{name} to read its `server` /
      // `datastore` / `namespace` fields. The /nodes/X/storage listing
      // doesn't return them, only the names + types.
      const wantedNs = (namespace || '').trim()
      let matchedStorage: string | null = null
      for (const s of (nodeStorages || [])) {
        if ((s.type || '').toLowerCase() !== 'pbs') continue
        const storageName: string = String(s.storage || '')
        if (!storageName) continue
        try {
          const cfg = await pveFetch<any>(conn, `/storage/${encodeURIComponent(storageName)}`)
          const cfgDatastore = String(cfg?.datastore || '')
          const cfgNamespace = String(cfg?.namespace || '').trim()
          const sameHost = samePbsServer(cfg ?? {}, pbsIdentity)
          const sameDs = cfgDatastore === datastore
          const sameNs = cfgNamespace === wantedNs
          if (sameHost && sameDs && sameNs) {
            matchedStorage = storageName
            break
          }
        } catch { /* continue probing other candidates */ }
      }
      if (!matchedStorage) {
        return NextResponse.json({
          error: `No PBS storage on node "${node}" reaches this backup server with datastore "${datastore}"${wantedNs ? ` and namespace "${wantedNs}"` : ''}. The storage ID can be any name, but its server (address or certificate fingerprint), datastore and namespace must match.`,
        }, { status: 409 })
      }
      // backupPath comes from /guests/{vmid}/backups already shaped as
      // `backup/<type>/<id>/<isoTime>` — drop into the volid form.
      archive = `${matchedStorage}:${backupPath}`
    }

    if (!archive) {
      return NextResponse.json({ error: "archive (or pbsBackup) is required" }, { status: 400 })
    }

    // PVE's PBSPlugin volname regex requires the timestamp to end strictly in
    // `Z`, no fractions: `\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$`. Any caller
    // that built the path from a raw `Date.toISOString()` (which always emits
    // `.NNNZ`) without stripping the millis would 500 here. Strip defensively
    // so any upstream miss doesn't surface as "unable to parse PBS volume name".
    archive = archive.replace(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d{1,6}Z$/, '$1Z')

    // Source / target storage validation for tenants. The archive volid
    // is shaped `<storage>:<volume-path>`; the prefix tells us where PVE
    // will read the backup from. If the caller bypassed the pbsBackup
    // path (which we already gated above) and supplied a raw archive,
    // make sure that storage lives inside the tenant's vDC. Same goes
    // for the optional `storage` parameter (where the restored disks
    // land): it must be one of the tenant's vDC storages.
    if (allowedStorages !== null) {
      const archiveStorage = archive.split(':', 2)[0] ?? ''
      if (!archiveStorage || !allowedStorages.has(archiveStorage)) {
        return NextResponse.json(
          { error: `Archive storage "${archiveStorage}" is not authorised for this tenant.` },
          { status: 403 },
        )
      }
    }

    // Container restored on the "default" storage: PVE would put every volume
    // on 'local' (see resolveCtRestoreStorage). Resolve it to the storage the
    // backup came from, or refuse with a usable message. Done before the
    // target check below so a tenant's restore is judged on the real target.
    let targetStorage: string | undefined = typeof storage === 'string' && storage ? storage : undefined
    if (type === 'lxc' && !targetStorage) {
      const resolved = await resolveCtRestoreStorage(conn, node, archive)
      if ('error' in resolved) {
        return NextResponse.json({ error: resolved.error }, { status: 400 })
      }
      targetStorage = resolved.storage
    }

    if (allowedStorages !== null && targetStorage && !(writableStorages ?? allowedStorages).has(targetStorage)) {
      return NextResponse.json(
        { error: allowedStorages.has(targetStorage) ? readOnlyLibraryError(targetStorage) : `Target storage "${targetStorage}" is not authorised for this tenant.` },
        { status: 403 },
      )
    }

    // PVE 9.3 refuses, inside the task, a backup of another guest over an
    // existing one. Said here, before any task, so the caller can choose to
    // overwrite anyway (the guest then keeps its own identity).
    const identityMismatch = overwritten
      ? await findIdentityMismatch(conn, node, archive, { ...overwritten, vmid })
      : null
    if (identityMismatch && allowIdentityMismatch !== true) {
      return NextResponse.json(
        {
          error: `The backup belongs to another guest: VM ${vmid} has its own identity. Allow restoring a backup of another guest to overwrite it anyway.`,
          code: 'BACKUP_OF_ANOTHER_GUEST',
          context: identityMismatch,
        },
        { status: 409 },
      )
    }

    // Resolve the tenant's vDC pool before the restore: qmrestore/vzrestore
    // land guests outside any pool unless told otherwise, and the guest would
    // then be invisible in the tenant's vDC scope (vDC membership is keyed on
    // PVE pool).
    let targetVdc: { id: string; pvePoolName: string } | null = null
    try {
      if (isTenant) {
        targetVdc = await prisma.vdc.findFirst({
          where: {
            tenantId,
            connectionId: id,
            enabled: true,
            nodes: { some: { nodeName: node } },
          },
          select: { id: true, pvePoolName: true },
        })
      }
    } catch (err: any) {
      console.error(`[restore-pool] failed to resolve target pool: ${safeLog(err?.message ?? err)}`)
    }
    const targetPool = targetVdc?.pvePoolName ?? vdc?.poolName ?? null

    // The backup itself, the VMID, the networks and the quota of a vDC
    // tenant's restore (lib/vdc/restoreGuard), judged on the vDC that receives
    // the guest.
    let keptCpu: KeptCpu | undefined
    if (infra.kind === 'iaas') {
      const receiving = targetVdc && targetVdc.id !== vdc?.vdcId
        ? await resolveVdcForTenant(tenantId, id, node, targetVdc.id)
        : vdc
      if (!receiving) return NextResponse.json({ error: 'No vDC on this connection — restore not allowed' }, { status: 403 })
      const verdict = await guardTenantRestore({
        tenantId, connectionId: id, conn, infra, vdc: receiving, node,
        type: type === 'lxc' ? 'lxc' : 'qemu', vmid: String(vmid), archive, sourceVerified,
        targetStorage, overwritten, overrides: { memory, cores, sockets },
      })
      if ('denied' in verdict) return verdict.denied
      releaseQuota = verdict.release
      keptCpu = verdict.cpu
    }

    // GPUs (#672): the VM a vDC tenant restores holds the GPUs of the backed-up
    // config, drawn on the contingent of the vDC whose pool receives it; a
    // forced restore gives back the GPUs of the VM it overwrites. A config that
    // cannot be read, or no vDC pool to receive the VM, cannot be checked.
    let gpuDemand: Awaited<ReturnType<typeof restoreContingentCheck>> | null = null
    if (vdcTenant && type !== 'lxc') {
      const unavailable = { ok: false as const, code: 'gpu_check_unavailable' as const }
      const hostpci = await archiveGpuConfig(conn, node, archive)
      if (!hostpci) return contingentRefusal(unavailable)
      if (Object.keys(hostpci).length > 0) {
        if (!targetVdc) return contingentRefusal(unavailable)
        releaseGpuLock = await holdVdcLock(targetVdc.id)
        gpuDemand = await restoreContingentCheck(targetVdc.id, id, targetVdc.pvePoolName, node, hostpci, force ? String(vmid) : null)
        if (gpuDemand.ok === false) return contingentRefusal(gpuDemand)
      }
    }

    // PVE has no /qmrestore or /vzrestore REST endpoint — those are CLI
    // commands. The actual restore lives behind POST /nodes/{node}/qemu
    // (with `archive=...`) and POST /nodes/{node}/lxc (with
    // `ostemplate=...,restore=1`). The original implementation pointed
    // at the CLI names and 501'd unconditionally.
    const isLxc = type === 'lxc'
    const endpoint = isLxc ? 'lxc' : 'qemu'

    const params: Record<string, string> = {
      vmid: String(vmid),
    }

    if (isLxc) {
      // For containers, the backup volid goes on `ostemplate` and we
      // must opt in to restore mode explicitly — otherwise PVE treats
      // the call as a fresh CT create and complains about missing args.
      params.ostemplate = archive
      params.restore = '1'
    } else {
      params.archive = archive
    }

    if (targetStorage) params.storage = targetStorage
    if (bwlimit) params.bwlimit = String(bwlimit)
    if (unique) params.unique = '1'
    if (start) params.start = '1'
    if (live && !isLxc) params['live-restore'] = '1'
    // `force=1` lets PVE overwrite an existing VMID — required when the
    // tenant chooses "Restore on top of source VM". Without it PVE
    // refuses with "VM/CT <id> already exists".
    if (force) params.force = '1'
    // Only sent where PVE found the guest identities to differ: a PVE before
    // 9.3 does not know the parameter.
    if (identityMismatch) params['allow-identity-mismatch'] = '1'
    // "Restore tags" off (#965): an empty `tags` override. PVE merges it into
    // the backed-up config it writes once the disks are restored, and that is
    // BEFORE it starts the guest (`start`) or boots it for a live restore, so
    // the guest is never tagged, not even for a moment, and a tag-based
    // Site Recovery job or DRS rule cannot pick it up. Works for qmrestore
    // (VMA and PBS) and pct restore alike; a PVE that cannot honour it fails
    // the call or the task, it never restores the tags silently. Absent or
    // true keeps PVE's behaviour: the backed-up tags come back.
    const omitTags = restoreTags === false
    if (omitTags) params.tags = ''

    // On a cluster the tenant does not own, the micro-segmentation zone is the
    // one the overwritten guest has now, none for a new guest: never the one of
    // the backup, and an overwrite without tags does not take it off.
    const zonePrefix = await reservedZonePrefix(id)
    if (zonePrefix) {
      try {
        const backup = parseArchiveConfig(String(await pveFetch<string>(conn, `/nodes/${encodeURIComponent(node)}/vzdump/extractconfig?volume=${encodeURIComponent(archive)}`) ?? ''))
        const held = zoneTagsHold(id, vmid)
        const replaced = overwritten
          ? await pveFetch<any>(conn, `/nodes/${encodeURIComponent(overwritten.node)}/${overwritten.type}/${encodeURIComponent(String(vmid))}/config`)
          : null
        const zone = replaced ? guestZoneTags(id, vmid, zonePrefix, replaced.tags, held) : []
        if (omitTags) params.tags = zone.join(';')
        else if (!sameTags(zoneTagsOf(backup.tags, zonePrefix), zone)) params.tags = withZoneTags(backup.tags, zonePrefix, zone).join(';')
      } catch (err: any) {
        console.warn(`[restore-zone] vmid=${safeLog(vmid)} tags unreadable: ${safeLog(err?.message ?? err)}`)
        return NextResponse.json({ error: 'Unable to read the tags of this backup right now. Please retry in a moment.' }, { status: 503 })
      }
    }

    // The vDC pool goes with the restore itself (ui#1532): PVE adds the guest
    // to it inside the task, before the autostart, so the guest never sits
    // outside its pool with the backed-up pxc_* tags, where the DRS would
    // group it with the provider's guests. A pool that no longer exists fails
    // the call up front instead of leaving an orphan guest. Placing it after
    // the task, as before, left that window open, and for good on a failed
    // pool update.
    if (targetPool) params.pool = targetPool

    // Override settings
    if (name) params.name = name
    if (memory) params.memory = String(memory)
    if (cores) params.cores = String(cores)
    if (sockets) params.sockets = String(sockets)

    // The CPU settings its vDC locks: with the restore, so that it never runs
    // with those of the backup, then checked once the task ended.
    Object.assign(params, cpuRestoreParams(keptCpu))

    // The archive brings its own NICs back. For a vDC tenant, one outside the
    // vDC was refused above (or comes back disconnected if the vDC changed
    // since), and one without a tag on a shared bridge gets its native VLAN
    // only. A VM takes them corrected with the restore, before any start;
    // Proxmox ignores them for a container, corrected after the task like a VM
    // whose archive cannot be read, and started after that only. An override
    // pins its MAC: left out when the caller asked for new ones.
    const restoreNetworks = vdcTenant ? await getAllowedNetworksForTenant(tenantId, id) : null
    let correctedByRestore = !isLxc
    if (restoreNetworks !== null && !isLxc) {
      try {
        const text = await pveFetch<string>(conn, `/nodes/${encodeURIComponent(node)}/vzdump/extractconfig?volume=${encodeURIComponent(archive)}`)
        const corrections = await nicCorrections(conn, node, parseArchiveConfig(String(text ?? '')), restoreNetworks)
        for (const [key, value] of Object.entries(corrections)) params[key] = unique ? stripMacFromNet(value) : value
      } catch (err: any) {
        console.warn(`[restore-network] vmid=${safeLog(vmid)} NICs corrected after the restore: ${safeLog(err?.message ?? err)}`)
        correctedByRestore = false
        if (params['live-restore']) {
          return NextResponse.json({ error: 'Unable to read the network interfaces of this backup, which a live restore needs' }, { status: 503 })
        }
      }
    }
    // Over an existing guest, HA would start it before it is corrected.
    if (overwritten && restoreNetworks !== null && !correctedByRestore && await haStartsGuest(conn, endpoint, vmid)) {
      return NextResponse.json({ error: 'Restore refused: this guest is under high availability, which would start it before its network interfaces are limited to this vDC. Restore it to a new ID, or ask your provider.' }, { status: 403 })
    }
    const startOnceCorrected = !!start && restoreNetworks !== null && !correctedByRestore
    if (startOnceCorrected) delete params.start

    if (restoreNetworks !== null) endHold = holdGuestNics(id, String(vmid))
    const cpuTarget = {
      conn, connectionId: id, vmid: String(vmid), taskNode: node,
      configPath: `/nodes/${encodeURIComponent(node)}/${endpoint}/${encodeURIComponent(String(vmid))}/config`,
    }
    const result = await askProxmox(endHold, () => keepGuestCpu(keptCpu, cpuTarget, () => pveFetch<string>(
      conn,
      `/nodes/${encodeURIComponent(node)}/${endpoint}`,
      {
        method: 'POST',
        body: new URLSearchParams(params).toString(),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    )))
    if (!result) endHold?.('no restore task to follow')

    // Released once the task is seen stopped, never on a lost poll or a timeout.
    const releaseGpuReservation = targetVdc && gpuDemand?.ok && gpuDemand.demand.length > 0
      ? reserveVdcGpus(targetVdc.id, String(vmid), gpuDemand.demand)
      : null
    releaseGpuLock?.()
    releaseGpuLock = null
    if (releaseQuota) {
      const release = releaseQuota
      releaseQuota = null
      if (result) after(() => releaseWhenTaskStops(conn, String(result), node, release))
      else release()
    }

    // roadmap#192: the restored guest shows on the next reload (locked while
    // the task runs), not after the inventory TTL.
    await refreshCachedGuests(id, conn, { type: endpoint, vmid })

    // ── Post-restore IPAM sync (qemu only) ──
    // qmrestore reinjects the saved netN/ipconfigN. For VMs that were
    // tracked by our IPAM before the backup, the same (subnet, mac)
    // tuple should produce the same IP — allocateIp is idempotent on
    // MAC, so a re-allocate with hint=ip just succeeds. For restores
    // into a fresh vmid with `unique=1`, PVE regenerates the MAC and
    // the helper allocates a fresh IP for it.
    //
    // Caveat: restoring without `unique=1` into another vmid while the
    // source VM still runs produces duplicate (subnet, mac) allocations
    // across vmids. The Restore UI defaults unique=1 for that clone case
    // but lets the user turn it off, so the sync runs best-effort and any
    // collision surfaces in the server logs.
    if (result) {
      const upid = String(result)
      const numericVmid = Number(vmid)
      const provisioned = restoreNetworks === null
        ? () => {}
        : beginProvisioning(id, String(vmid), ['network'], { ttlMs: GUEST_TASK_WAIT.timeoutMs })
      const followUp = async () => {
        let taskError: unknown = null
        try {
          await waitForTask(conn, node, upid, GUEST_TASK_WAIT)
        } catch (err: any) {
          console.error(`[restore] waitForTask failed for vmid=${safeLog(vmid)}: ${safeLog(err?.message ?? err)}`)
          taskError = err
          if (endHold) await endAfterFailedTask(endHold, conn, `/nodes/${encodeURIComponent(node)}/${endpoint}/${encodeURIComponent(String(numericVmid))}/config`, `restore task: ${err?.message ?? err}`)
          provisioned('network', `restore task: ${err?.message ?? err}`)
        }

        // Drop the blank `tags:` line the empty override leaves behind.
        if (params.tags === '') await clearRestoredTags({ conn, node, isLxc, vmid: numericVmid })

        if (taskError) return

        // Task over: the lock is gone and a vDC tenant's mask (keyed on the
        // pool the task placed the guest in) lets the guest through on a reload.
        await refreshCachedGuests(id, conn)

        let networkError: string | undefined
        if (restoreNetworks !== null) {
          networkError = await limitGuestNics({
            conn, node, networks: restoreNetworks, logTag: `[restore-network] vmid=${safeLog(numericVmid)}`,
            configPath: `/nodes/${encodeURIComponent(node)}/${endpoint}/${encodeURIComponent(String(numericVmid))}/config`,
          })
        }

        // The archive brings back its own NIC firewall flags: a guest a vDC
        // tenant restores is filtered by the provider's policy (#1539).
        if (vdcTenant) {
          await filterRestoredNics(conn, `/nodes/${encodeURIComponent(node)}/${endpoint}/${encodeURIComponent(String(numericVmid))}/config`, `[restore-nic-firewall] vmid=${safeLog(numericVmid)}`)
        }
        endHold?.(networkError)
        provisioned('network', networkError)

        if (startOnceCorrected && !networkError) {
          try {
            await pveFetch(conn, `/nodes/${encodeURIComponent(node)}/${endpoint}/${encodeURIComponent(String(numericVmid))}/status/start`, { method: 'POST' })
          } catch (err: any) {
            console.error(`[restore] start failed for vmid=${safeLog(numericVmid)}: ${safeLog(err?.message ?? err)}`)
          }
        }

        // ── Post-restore storage-tier QoS restamp ──
        // Storage policies are resolved once above (pre-PVE-call) since
        // after() runs outside the request context. qemu only:
        // DATA_DISK_KEY_RE only matches qemu drive keys (scsi/virtio/ide/
        // sata), lxc mountpoints use a different shape entirely.
        if (!isLxc && restorePolicies.size > 0) {
          const restoreCfgPath = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(String(numericVmid))}/config`
          await restampGuestDrives({
            conn, configPath: restoreCfgPath, policies: restorePolicies,
            logTag: `[restore-qos-stamp] vmid=${safeLog(numericVmid)}`,
          })
        }

        // IPAM sync — qemu only (lxc network config is shaped differently
        // and isn't tracked by syncIpamForVmConfig today).
        if (isLxc) return

        try {
          const restoredConfig = await pveFetch<any>(
            conn,
            `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(String(numericVmid))}/config`
          )

          const sync = await syncIpamForVmConfig({
            before: null,
            after: restoredConfig,
            conn,
            connectionId: id,
            vmid: numericVmid,
            hostname: typeof name === 'string' ? name : (restoredConfig?.name ?? null),
          })

          // Push back any ipconfigN corrections (auto-pick / hint conflict
          // resolution) so the restored VM boots with the IPAM-allocated
          // IP rather than whatever the backup had baked in.
          if (Object.keys(sync.bodyOverrides).length > 0) {
            const patch = new URLSearchParams()
            for (const [k, v] of Object.entries(sync.bodyOverrides)) patch.set(k, v)
            try {
              await pveFetch<any>(
                conn,
                `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(String(numericVmid))}/config`,
                {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                  body: patch.toString(),
                }
              )
            } catch (err: any) {
              console.error(`[restore-ipam-sync] PVE PUT config failed for vmid=${numericVmid}: ${safeLog(err?.message ?? err)}`)
              try { await sync.rollback() } catch { /* tolerate */ }
              try { await releaseAllocationsForVm(id, numericVmid) } catch { /* tolerate */ }
            }
          }
        } catch (err: any) {
          console.error(`[restore-ipam-sync] post-restore IPAM sync failed for vmid=${safeLog(vmid)}: ${safeLog(err?.message ?? err)}`)
          // Best-effort cleanup so a failed sync doesn't leak partial
          // allocations. The restored VM stays, data loss > drift.
          try { await releaseAllocationsForVm(id, numericVmid) } catch { /* tolerate */ }
        }
      }
      // The GPUs stay reserved until the VM sits in its pool, or the task is seen failed.
      after(async () => {
        try {
          await followUp()
        } finally {
          endHold?.('restore follow-up interrupted')
          if (releaseGpuReservation) await releaseWhenTaskStops(conn, upid, node, releaseGpuReservation)
        }
      })
    }

    const { audit } = await import("@/lib/audit")
    await audit({
      action: "restore",
      category: "backups",
      resourceType: "vm",
      resourceId: String(vmid),
      details: { node, connectionId: id, archive, storage: targetStorage, type, ...(omitTags ? { restoreTags: false } : {}) },
    })

    return NextResponse.json({
      success: true,
      data: result,
      message: `Restore of ${isLxc ? 'CT' : 'VM'} ${vmid} started`,
    })
  } catch (e: any) {
    endHold?.('restore request interrupted')
    console.error('Error restoring backup:', e)
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  } finally {
    releaseGpuLock?.()
    releaseQuota?.()
  }
}

export const POST = withAudit({ category: "backups", resourceType: "node", resourceParam: "node", action: "restore" }, withPublicApiGuard("vm-restore", handler))
