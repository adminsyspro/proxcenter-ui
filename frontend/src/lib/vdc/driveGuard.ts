// src/lib/vdc/driveGuard.ts
// Shared enforcement for every route that writes tenant disk config to PVE
// (config PUT, guest create). Spec §5.3: verdicts run on the UNION scope,
// iaas tenants only; provider and MSP flows are untouched.
//
// Also hosts the post-write storage-tier QoS restamp (`restampGuestDrives`),
// shared by clone/restore/snapshot-rollback so the after() GET-patch-PUT
// loop isn't triplicated across routes, and the import-from metering helper
// (`meterImportRefs`) shared by the config PUT and guest create routes.

import { volumeSizeReader } from '@/lib/inventory/guestDiskTotals'
import { pveFetch } from '@/lib/proxmox/client'
import { formatPveSize, parsePveSize, pveDriveSize } from '@/lib/proxmox/diskSize'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { safeLog } from '@/lib/log/sanitize'

import { tenantGuestParamError } from './guestParams'
import { isTenantSnippet, loadTenantSlugs, resolveUploadOwner } from './scope'

import {
  AUX_DISK_KEY_RE, DATA_DISK_KEY_RE, LXC_DISK_KEY_RE, cicustomFiles, isTenantDiskKey, stampDriveQos, validateDriveAgainstScope, parseDriveString,
  type DriveQosCaps, type ParsedDrive,
} from './drives'

export class DriveScopeError extends Error {
  /** 403 for what is not the tenant's, 400 for a body that says nothing usable. */
  constructor(message: string, readonly status: 400 | 403 = 403) {
    super(message)
  }
}

/** A validated drive carrying an import-from option (spec Finding I2): PVE
 *  allocates the SOURCE volume's full size regardless of the declared
 *  size, so every such drive must be re-metered against the REAL source
 *  size, not just the ones declaring 0/no size. `declaredMb` is whatever
 *  the main enforceTenantDrives loop already counted for this drive (0 when
 *  newAllocationGb is null/0); meterImportRefs only adds the DELTA on top,
 *  it never re-counts the declared part. */
export interface ImportRef {
  key: string
  targetStorage: string
  sourceVolid: string
  declaredMb: number
}

export interface DriveEnforcement {
  addStorageMbByStorage: Record<string, number>
  totalAddMb: number
  importRefs: ImportRef[]
  /** An existing disk is written at the size read now: the write must hold to the config it was read with. */
  bindDigest?: boolean
}

/** A backup, a template or a snippet is a file of the storage, never the disk of a guest. */
const NOT_A_DISK_RE = /^[^:]+:(?:backup|vztmpl|snippets)\//

/** A disk inside an archive of an import directory; the archive is the group. */
const ARCHIVED_DISK_RE = /^([^:]+:import\/[^/]+)\/[^/]+$/

/** The size Proxmox gives a container root disk nobody asked for, in GB. */
const DEFAULT_ROOTFS_GB = 4

/** A volume Proxmox creates with the write, and sizes itself. */
const NEW_VOLUME_RE = /^[^:]+:(?:\d+(?:\.\d+)?|cloudinit)$/

/**
 * The line with the size its volume has. Proxmox keeps the `size=` it is given
 * for a disk the guest already carries, and the quota reads it back: the
 * tenant's own is never kept. The storage decides, else the configuration;
 * with neither the option is dropped. It is not refused when it differs, since
 * an editor sends back the whole line it read, possibly before a resize.
 */
async function withRealSize(
  raw: string,
  drive: ParsedDrive,
  sizeOf: (volid: string) => Promise<number>,
  configs: Array<Record<string, unknown> | null | undefined>,
): Promise<string> {
  const sent = drive.opts.find(([k]) => k === 'size')?.[1]
  let bytes = 0
  if (!NEW_VOLUME_RE.test(drive.head)) {
    bytes = await sizeOf(drive.head).catch((err: any) => {
      console.warn(`[drive-size] size of "${safeLog(drive.head)}" unreadable: ${safeLog(err?.message ?? err)}`)
      return 0
    })
    for (const config of configs) {
      if (bytes > 0) break
      const held = Object.entries(config ?? {}).find(([key, value]) =>
        (DATA_DISK_KEY_RE.test(key) || AUX_DISK_KEY_RE.test(key) || LXC_DISK_KEY_RE.test(key)) && String(value).split(',')[0].trim() === drive.head)
      bytes = pveDriveSize(held?.[1])
    }
  }
  if (sent === undefined ? bytes <= 0 : bytes > 0 && parsePveSize(sent) === bytes) return raw
  const kept = drive.opts.filter(([k]) => k !== 'size').map(([k, v]) => `${k}=${v}`)
  return [drive.head, ...kept, ...(bytes > 0 ? [`size=${formatPveSize(bytes)}`] : [])].join(',')
}

export async function enforceTenantDrives(args: {
  tenantId: string
  connectionId: string
  conn: Parameters<typeof pveFetch>[0]
  /** The node of the guest, where the size of its volumes is read. */
  node: string
  type: 'qemu' | 'lxc'
  body: Record<string, any>
  /** The guest id being created or reconfigured. A drive may only reference an
   *  existing volume owned by this guest; references to other guests' volumes
   *  on shared storage are refused. */
  targetVmid: string
  /** The body creates the guest: every option of it is forwarded. */
  create?: boolean
  /** The configuration of the guest before an update. */
  currentConfig?: Record<string, unknown> | null
  /** The configuration the guest runs with, which a `revert` gives back. */
  runningConfig?: Record<string, unknown> | null
}): Promise<DriveEnforcement | null> {
  const infra = await getTenantInfrastructureScope(args.tenantId, { ignoreVdcContext: true })
  if (infra.kind !== 'iaas') return null
  const scope = infra.vdcScope
  if (!scope) throw new DriveScopeError('Tenant vDC scope not resolved')

  const allowedStorages = scope.storagesByConnection.get(args.connectionId) ?? new Set<string>()
  // Library-only storages: reachable as ISO source, refused as disk target.
  // A scope without the writable map (older fixtures) treats every visible
  // storage as writable, which is the pre-#894 behaviour.
  const writable = scope.writableStoragesByConnection?.get(args.connectionId) ?? allowedStorages
  const readOnlyStorages = new Set(
    [...(scope.isoLibrariesByConnection?.get(args.connectionId) ?? [])].filter(s => !writable.has(s)),
  )
  const policies = scope.storagePoliciesByConnection.get(args.connectionId) ?? new Map()

  const addStorageMbByStorage: Record<string, number> = {}
  let totalAddMb = 0
  const importRefs: ImportRef[] = []
  let bindDigest = false

  const reverted = typeof args.body.revert === 'string' ? args.body.revert.split(',').map(key => [key.trim(), args.runningConfig?.[key.trim()]]) : []
  const paramError = tenantGuestParamError(args.type, { ...Object.fromEntries(reverted), ...args.body }, args)
  if (paramError) throw new DriveScopeError(paramError.error, paramError.status)

  // Named files (#894): on a library shared between tenants the listing hides
  // the other tenants' uploads, and the provider's PVE token would still read
  // them by name. Resolve the owner of every `custom-*` file the body
  // references and refuse what is not ours. A storage the tenant writes to
  // holds its own uploads under any name, but never another tenant's.
  const libraries = scope.isoLibrariesByConnection?.get(args.connectionId) ?? new Set<string>()
  let slugs: { mine: string; all: string[] } | null = null
  const refuseForeignFile = async (key: string, volid: string) => {
    const colon = volid.indexOf(':')
    // A disk of an archive has two names, `import/<archive>.ova/<disk>`: each is judged.
    for (const name of volid.slice(colon + 1).split('/').slice(1)) {
      if (!name.startsWith('custom-')) continue
      slugs ??= await loadTenantSlugs(args.tenantId)
      const owner = resolveUploadOwner(name, slugs.all)
      if (owner.kind === 'tenant' ? owner.slug !== slugs.mine : libraries.has(volid.slice(0, colon))) {
        throw new DriveScopeError(`${key}: "${name}" is not yours to mount.`)
      }
    }
  }

  // `storage` is where Proxmox puts the root disk of a container that names
  // none: written out, it is judged and counted like any other disk.
  if (args.create && args.body.storage !== undefined && args.body.storage !== null && !writable.has(String(args.body.storage))) {
    throw new DriveScopeError('storage: this storage is not part of your vDC.')
  }
  if (args.create && args.type === 'lxc') {
    if (!args.body.rootfs) {
      if (!args.body.storage) throw new DriveScopeError('rootfs: a container needs a root disk on a storage of your vDC.', 400)
      args.body.rootfs = `${args.body.storage}:${DEFAULT_ROOTFS_GB}`
    }
    if (args.body.ostemplate) {
      const template = String(args.body.ostemplate)
      if (!allowedStorages.has(template.split(':', 1)[0])) throw new DriveScopeError('ostemplate: this storage is not part of your vDC.')
      await refuseForeignFile('ostemplate', template)
    }
  }

  // The hibernation state is a volume like a disk: it lands on a storage of
  // the vDC or nowhere (roadmap#201). Empty clears it, back to the default.
  const stateStorage = args.body.vmstatestorage
  if (args.type === 'qemu' && stateStorage !== undefined && String(stateStorage) !== '' && !writable.has(String(stateStorage))) {
    throw new DriveScopeError('vmstatestorage: this storage is not part of your vDC.')
  }

  // cicustom hands the content of a file to the guest: a file of the tenant,
  // on a storage of the vDC, or one the guest already carries.
  const cicustom = args.body.cicustom
  if (args.type === 'qemu' && cicustom !== undefined && String(cicustom ?? '').trim() !== '') {
    const files = cicustomFiles(cicustom)
    if (files === null) throw new DriveScopeError('cicustom: expected user=, network=, meta= or vendor= followed by storage:snippets/file.', 400)
    const carried = new Set((cicustomFiles(args.currentConfig?.cicustom) ?? []).map(f => `${f.storage}:${f.path}`))
    for (const { storage, path } of files) {
      if (carried.has(`${storage}:${path}`)) continue
      if (!allowedStorages.has(storage)) throw new DriveScopeError('cicustom: this storage is not part of your vDC.')
      slugs ??= await loadTenantSlugs(args.tenantId)
      if (!isTenantSnippet(path, slugs)) {
        throw new DriveScopeError(`cicustom: "${path}" is not one of your files. Your provider names yours custom-${slugs.mine}-<name>.`)
      }
    }
  }

  for (const key of Object.keys(args.body)) {
    if (!isTenantDiskKey(key, args.type)) continue
    const raw = String(args.body[key] ?? '')
    const verdict = validateDriveAgainstScope(key, raw, allowedStorages, readOnlyStorages, args.targetVmid)
    if (verdict.ok === false) throw new DriveScopeError(verdict.error)
    const { drive } = verdict

    // PVE also reads the volume from an option of the line, which then replaces
    // the first field: the one every check below judges and counts.
    if (drive.opts.some(([k]) => k === 'file' || k === 'volume')) {
      throw new DriveScopeError(`${key}: the volume is named once, as the first field.`, 400)
    }

    const importFrom = drive.opts.find(([k]) => k === 'import-from')?.[1]
    if (drive.storage) await refuseForeignFile(key, drive.head)
    if (importFrom) {
      if (readOnlyStorages.has(importFrom.split(':', 1)[0])) {
        throw new DriveScopeError(`${key}: an ISO library cannot be used as a source of VM disks.`)
      }
      await refuseForeignFile(key, importFrom)
    }
    for (const volid of [drive.head, importFrom ?? '']) {
      if (NOT_A_DISK_RE.test(volid)) throw new DriveScopeError(`${key}: "${volid}" is not a disk.`)
    }

    // A container volume of size 0 is a directory without any limit.
    if (args.type === 'lxc' && drive.newAllocationGb === 0) {
      throw new DriveScopeError(`${key}: a container volume needs a size.`, 400)
    }

    // An ISO is not a disk of the guest, a detached volume has no size of its
    // own in the configuration: the usage asks its storage.
    if (key.startsWith('unused')) args.body[key] = drive.head
    else if (drive.storage && !drive.head.includes(':iso/')) {
      const measured = !NEW_VOLUME_RE.test(drive.head)
      args.body[key] = await withRealSize(raw, drive, volid => volumeSizeReader(args.conn)(args.node, volid), [args.currentConfig, args.runningConfig])
      bindDigest ||= measured
    }

    // Stamping is deliberately NOT exempted for cdrom lines: a tenant could
    // spoof media=cdrom on a data disk key to dodge the QoS caps, and
    // stampDriveQos itself already strips-and-stamps cdrom lines too.
    if (args.type === 'qemu' && DATA_DISK_KEY_RE.test(key) && drive.storage) {
      args.body[key] = stampDriveQos(String(args.body[key]), policies.get(drive.storage))
    }
    let declaredMb = 0
    if (drive.storage && drive.newAllocationGb !== null && drive.newAllocationGb > 0) {
      declaredMb = Math.round(drive.newAllocationGb * 1024)
      addStorageMbByStorage[drive.storage] = (addStorageMbByStorage[drive.storage] ?? 0) + declaredMb
      totalAddMb += declaredMb
    }
    if (drive.storage) {
      // A declared size next to import-from is only a LOWER bound: PVE
      // still allocates the source volume's full size regardless of what
      // the tenant typed (`gold:1,import-from=...` costs as much as
      // `gold:0,import-from=...`). Capture the ref for EVERY import-from
      // drive, not only the 0/absent-size shape (refuse-nothing: import is
      // a legitimate CreateVmDialog flow): hand the caller the reference,
      // declared amount included, so it can meter the REAL source size.
      if (importFrom) {
        importRefs.push({ key, targetStorage: drive.storage, sourceVolid: importFrom, declaredMb })
      }
    }
  }
  return { addStorageMbByStorage, totalAddMb, importRefs, ...(bindDigest ? { bindDigest } : {}) }
}

/** Resolve the real size (MB) of each import-from source volume and return
 *  an ADDITIONAL addStorageMbByStorage/totalAddMb pair to fold on top of
 *  the caller's existing metering (spec Finding I2: meter, never refuse).
 *  Each ref's `declaredMb` was already counted by enforceTenantDrives's main
 *  loop, so this only adds `max(0, sourceMb - declaredMb)`: the part PVE
 *  allocates beyond what the tenant declared, never the full source size
 *  again (that would double-count the declared portion). One storage
 *  content listing per DISTINCT source storage: a tenant importing several
 *  disks from the same source storage doesn't cost several PVE round-trips.
 *  A source its storage does not list, or a disk of an archive without a
 *  readable size, is refused: Proxmox could still find it, uncounted.
 *  Fail-open when the listing itself fails (it throws, unexpected shape):
 *  logged and skipped, the declared metering the caller already has
 *  stands unchanged, same class as the rest of
 *  the lot's best-effort metering (e.g. getVdcStorageUsedMb in quota.ts). */
export async function meterImportRefs(
  conn: any,
  node: string,
  importRefs: ImportRef[],
): Promise<{ addStorageMbByStorage: Record<string, number>; totalAddMb: number }> {
  const addStorageMbByStorage: Record<string, number> = {}
  let totalAddMb = 0
  const contentByStorage = new Map<string, any[] | null>()

  for (const ref of importRefs) {
    const srcStorage = ref.sourceVolid.split(':', 2)[0] ?? ''
    if (!srcStorage) continue

    if (!contentByStorage.has(srcStorage)) {
      try {
        const content = await pveFetch<any[]>(
          conn,
          `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(srcStorage)}/content`,
        )
        if (!Array.isArray(content)) {
          console.warn(`[import-meter] unexpected content listing shape for "${safeLog(srcStorage)}" on "${safeLog(node)}"`)
          contentByStorage.set(srcStorage, null)
        } else {
          contentByStorage.set(srcStorage, content)
        }
      } catch (err: any) {
        console.warn(`[import-meter] content listing failed for "${safeLog(srcStorage)}" on "${safeLog(node)}": ${safeLog(err?.message ?? err)}`)
        contentByStorage.set(srcStorage, null)
      }
    }

    const content = contentByStorage.get(srcStorage)
    if (!content) continue

    const vol = content.find((v: any) => v?.volid === ref.sourceVolid)
    // The listing has the archive, not the disks it holds.
    const archive = vol ? undefined : ARCHIVED_DISK_RE.exec(ref.sourceVolid)?.[1]
    if (!vol && !(archive && content.some((v: any) => v?.volid === archive))) {
      throw new DriveScopeError(`${ref.key}: "${ref.sourceVolid}" is not on its storage.`, 400)
    }

    let bytes = Number(vol?.size) || 0
    // The listing gives the size of an import file, which holds a disk that
    // may be far larger.
    if (ref.sourceVolid.startsWith(`${srcStorage}:import/`)) {
      const held = await volumeSizeReader(conn)(node, ref.sourceVolid).catch((err: any) => {
        console.warn(`[import-meter] size of "${safeLog(ref.sourceVolid)}" unreadable: ${safeLog(err?.message ?? err)}`)
        return 0
      })
      bytes = Math.max(bytes, held)
      if (archive && bytes <= 0) {
        throw new DriveScopeError(`${ref.key}: the size of "${ref.sourceVolid}" cannot be read, so it cannot be counted in your quota.`, 400)
      }
    }
    if (bytes <= 0) continue
    const sourceMb = Math.round(bytes / 1048576)
    const additionalMb = Math.max(0, sourceMb - ref.declaredMb)
    if (additionalMb <= 0) continue
    addStorageMbByStorage[ref.targetStorage] = (addStorageMbByStorage[ref.targetStorage] ?? 0) + additionalMb
    totalAddMb += additionalMb
  }

  return { addStorageMbByStorage, totalAddMb }
}

/** Post-write storage-tier QoS restamp: GET the guest config, re-stamp every
 *  DATA disk whose storage carries a tier policy, PUT only if something
 *  actually changed. Shared by the clone/restore/snapshot-rollback after()
 *  blocks (spec §5.3 + Finding I1) and the bulk policy-apply route (spec
 *  §11): each after() block schedules its own waitForTask on the write's
 *  UPID, then calls this once the task has settled; the bulk-apply route
 *  calls it directly per already-running VM. Never throws: a failure here
 *  must not surface as a failed clone/restore/rollback, it only logs.
 *  `logTag` should already carry the guest identifier (e.g.
 *  `` `[clone-qos-stamp] vmid=${newid}` ``) so a failure can be traced back
 *  to the guest it happened for; the caller's own interpolations into it
 *  must already be safeLog'd (raw path/body segments can carry
 *  log-injection-prone characters). Returns the disk keys whose line
 *  actually changed (empty when nothing needed re-stamping OR the GET/PUT
 *  failed): the bulk-apply route uses this to report a per-VM
 *  updated/unchanged status; the three fire-and-forget callers ignore it. */
export async function restampGuestDrives(args: {
  conn: any
  configPath: string
  policies: Map<string, DriveQosCaps>
  logTag: string
}): Promise<{ stamped: string[] }> {
  const { conn, configPath, policies, logTag } = args
  const stamped: string[] = []
  try {
    const cfg = await pveFetch<any>(conn, configPath)
    const patch = new URLSearchParams()
    for (const [k, v] of Object.entries(cfg || {})) {
      if (!DATA_DISK_KEY_RE.test(k)) continue
      const parsed = parseDriveString(String(v ?? ''))
      if (parsed.ok === false || parsed.drive.storage === null) continue
      const caps = policies.get(parsed.drive.storage)
      if (!caps) continue
      const newLine = stampDriveQos(String(v), caps)
      if (newLine !== String(v)) {
        patch.set(k, newLine)
        stamped.push(k)
      }
    }
    if (Array.from(patch.keys()).length > 0) {
      await pveFetch<any>(conn, configPath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: patch.toString(),
      })
    }
  } catch (err: any) {
    console.error(`${logTag} failed: ${safeLog(err?.message ?? err)}`)
    return { stamped: [] }
  }
  return { stamped }
}
