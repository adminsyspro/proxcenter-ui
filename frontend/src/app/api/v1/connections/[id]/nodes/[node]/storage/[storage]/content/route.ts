import { NextResponse } from "next/server"

import { parseMetaCtime } from "@/lib/backups/coverage"
import { mapWithConcurrency } from "@/lib/inventory/concurrency"
import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { buildStorageResourceId, checkPermission, getRBACContext, guestPerimeterAllows, loadGuestVisibilityCheck, PERMISSIONS } from "@/lib/rbac"
import { getCurrentTenantId } from "@/lib/tenant"
import { getTenantInfrastructureScope, maskingScope } from "@/lib/tenant/infraScope"
import { isTenantPbsStorage } from "@/lib/vdc/fileRestoreScope"
import { tenantGuestVisibility } from "@/lib/vdc/guestScope"
import { isLibraryOnlyStorage, loadTenantSlugs, resolveUploadOwner } from "@/lib/vdc/scope"

export const runtime = "nodejs"

// Content types where ProxCenter writes tenant-prefixed files
// (`custom-<slug>-*`) via the templates flow. On these we filter the
// listing by tenant ownership so cross-tenant enumeration is impossible
// on storages shared between vDCs (e.g. a single `local` ISO store
// attached to multiple tenants). Files without the prefix are treated as
// "unknown ownership" and dropped for tenants — explicit decision to
// not guess ownership of legacy / manually-dropped files.
const TENANT_FILTERED_CONTENT = new Set(['iso', 'import'])
type VolumeItem = { content?: string; volid?: string; vmid?: number | string; ctime?: number }
type GuestRow = { vmid: number | string; node?: string; type?: string; tags?: string; pool?: string }
// Volumes Proxmox files under a guest (`vmid` of the item).
const GUEST_CONTENT = new Set(['images', 'rootdir', 'backup'])
const isGuestVolume = (item: VolumeItem) => GUEST_CONTENT.has(String(item?.content || ''))

type PveConn = Parameters<typeof pveFetch>[0]

/** Every guest of the cluster; null when they cannot be read. */
async function clusterGuests(conn: PveConn): Promise<GuestRow[] | null> {
  const rows = await pveFetch<GuestRow[] | null>(conn, "/cluster/resources?type=vm").catch(() => null)
  return Array.isArray(rows) ? rows : null
}

/** VMIDs of the guests of a connection the caller's own grants show; null when they cannot be read. */
async function callerGuests(conn: PveConn, connId: string): Promise<Set<string> | null> {
  const rows = await clusterGuests(conn)
  const ctx = await getRBACContext()
  if (!rows || !ctx) return null
  const sees = await loadGuestVisibilityCheck(ctx.principal, PERMISSIONS.VM_VIEW, ctx.tenantId)
  return new Set(rows
    .filter(g => sees({ connId, node: g.node, type: g.type, vmid: g.vmid, tags: g.tags, pool: g.pool }))
    .map(g => String(g.vmid)))
}

/**
 * The backups older than the VM that bears their VMID: made of an earlier
 * guest, maybe someone else's. One config read per VM with backups; a config
 * that cannot be read dates nothing, so its backups count as older. A
 * container carries no creation date.
 */
async function backupsOfEarlierGuests(conn: PveConn, guests: GuestRow[], backups: VolumeItem[]): Promise<Set<VolumeItem>> {
  const vmids = new Set(backups.map(b => String(b.vmid)))
  const vms = guests.filter(g => g.type === "qemu" && vmids.has(String(g.vmid)))
  const createdAt = new Map(await mapWithConcurrency(vms, 4, async g => {
    const path = `/nodes/${encodeURIComponent(String(g.node))}/qemu/${encodeURIComponent(String(g.vmid))}/config`
    return [String(g.vmid), await pveFetch<unknown>(conn, path).then(c => parseMetaCtime(c) ?? 0, () => Infinity)] as const
  }))
  return new Set(backups.filter(b => Number(b.ctime ?? 0) < (createdAt.get(String(b.vmid)) ?? 0)))
}

// GET /api/v1/connections/{id}/nodes/{node}/storage/{storage}/content?content=iso
export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string; node: string; storage: string }> }
) {
  try {
    const { id, node, storage } = await ctx.params

    // Flat-scoped callers (vm/tag/pool) never match a connection resource, so
    // the ISO picker of the creation wizard used to 403 (issue #262). The vDC
    // storage mask below still applies to them unchanged. Browsing is its own
    // right (issue #920): every built-in role holding vm.view carries it. The
    // resource is the storage itself (issue #921): a connection grant still
    // covers it, a `storage` scope covers this storage and no other.
    const denied = await checkPermission(PERMISSIONS.STORAGE_CONTENT, "storage", buildStorageResourceId(id, storage))

    if (denied && !(await guestPerimeterAllows(id, PERMISSIONS.STORAGE_CONTENT))) return denied

    // Tenants may browse content (mainly ISOs for the VM create picker) ONLY
    // on storages assigned to their vDC — super admins are unrestricted
    // (getVdcScope returns null for them). Stops cross-tenant enumeration on
    // shared storages the tenant never attached.
    const tenantId = await getCurrentTenantId()
    // provider + msp see the full cluster (maskingScope null → no filtering);
    // iaas tenants are restricted to their vDC storages.
    const infra = await getTenantInfrastructureScope(tenantId)
    const scope = maskingScope(infra)
    if (scope) {
      const allowed = scope.storagesByConnection.get(id)
      if (!allowed || !allowed.has(storage)) {
        return NextResponse.json({ error: "Storage not accessible" }, { status: 403 })
      }
      // A per-node storage id (`local`) exists on every node: only the vDC's
      // own nodes may be browsed, or a tenant could read another node's copy.
      const nodes = scope.nodesByConnection?.get(id)
      if (nodes && nodes.size > 0 && !nodes.has(node)) {
        return NextResponse.json({ error: "Node not accessible" }, { status: 403 })
      }
    }
    // ISO library (#894): the provider's catalogue (files without a
    // `custom-` prefix) is visible to every vDC granted the storage; files
    // uploaded by a tenant (`custom-<slug>-*`) stay visible to their owner
    // only. A storage reached ONLY through a library grant is an ISO source
    // and nothing else: its images, backups or templates are never listed.
    const isIsoLibrary = !!scope?.isoLibrariesByConnection?.get(id)?.has(storage)
    const libraryOnly = !!scope && isLibraryOnlyStorage(scope, id, storage)

    // Ownership of tenant-prefixed files is resolved on the longest matching
    // slug (`custom-acme-prod-x` belongs to acme-prod, never to acme). Super
    // admins skip this entirely — they get the unfiltered listing.
    let slugs: { mine: string; all: string[] } | null = null
    if (scope) slugs = await loadTenantSlugs(tenantId)

    const conn = await getConnectionById(id)

    const url = new URL(req.url)
    const contentType = url.searchParams.get("content") || ""

    const query = contentType ? `?content=${encodeURIComponent(contentType)}` : ""
    // NFS/SMB stores enumerate every file and can be slow on large shares.
    // This endpoint is user-triggered (click on storage), not polled, so we
    // can afford a generous timeout. Default 8s is too short for big NFS.
    const data = await pveFetch<VolumeItem[]>(
      conn,
      `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content${query}`,
      {},
      { timeoutMs: 30_000 }
    )

    // Tenant ownership filter — applied per-item using each item's `content`
    // attribute. We can't shortcut on the request's `?content=` param because
    // PVE accepts comma-separated lists (`?content=images,import`) and a
    // mixed listing must keep VM disks visible while filtering imports.
    //
    // Rule (tenant only): drop items whose content type is in
    // TENANT_FILTERED_CONTENT and whose volid filename does NOT start with
    // `custom-<tenantSlug>-`. A guest's volumes (disks, backups) are listed to
    // the tenant holding that guest, as they are for a deletion; the storage
    // of its own PBS namespace holds its backups only, and elsewhere a backup
    // older than its VM is an earlier guest's. Container templates
    // stay visible: they are the catalogue a container is created from.
    let payload = data || []
    if (slugs) {
      const { mine, all } = slugs
      const guestVolumes = payload.filter(isGuestVolume)
      const resources = guestVolumes.length > 0 && !libraryOnly ? await clusterGuests(conn) : null
      const guests = guestVolumes.length > 0 && !libraryOnly ? await tenantGuestVisibility(tenantId, conn, id, { infra, resources }) : null
      if (guests instanceof Response) return guests
      const ownBackups = guestVolumes.some(item => item.content === 'backup') && await isTenantPbsStorage(tenantId, id, storage)
      const ofTheTenant = guests && !ownBackups ? guestVolumes.filter(item => item.content === 'backup' && guests.has(null, item.vmid ?? '')) : []
      const earlier = await backupsOfEarlierGuests(conn, resources ?? [], ofTheTenant)
      payload = payload.filter(item => {
        const itemContent = String(item?.content || '')
        if (libraryOnly && itemContent !== 'iso') return false
        if (GUEST_CONTENT.has(itemContent)) {
          return (itemContent === 'backup' && ownBackups) || (!!guests?.has(null, item?.vmid ?? '') && !earlier.has(item))
        }
        if (!TENANT_FILTERED_CONTENT.has(itemContent)) return true
        const volid: string = String(item?.volid || '')
        const slash = volid.lastIndexOf('/')
        if (slash < 0) return false
        const owner = resolveUploadOwner(volid.slice(slash + 1), all)
        if (owner.kind === 'tenant') return owner.slug === mine
        // Provider catalogue is visible on a library only; a `custom-` file
        // matching no tenant is nobody's and stays hidden.
        return isIsoLibrary && owner.kind === 'provider'
      })
    }

    // Let in through its guests and not through the storage: the ISOs and
    // templates stay listed, the disks and backups only for those guests.
    if (denied && payload.some(isGuestVolume)) {
      const own = await callerGuests(conn, id)
      if (!own) return NextResponse.json({ error: "Unable to verify the guests of this storage" }, { status: 503 })
      payload = payload.filter(item => !isGuestVolume(item) || own.has(String(item?.vmid ?? "")))
    }

    return NextResponse.json({ data: payload })
  } catch (e: any) {
    console.error("Error fetching storage content:", String(e?.message || e).replace(/[\r\n]/g, ''))
    return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}
