// src/lib/vdc/volumeGuard.ts
// Which volumes of a storage are a vDC tenant's. Several tenants and the
// provider may keep theirs on the same storage: a guest disk and a backup
// belong to their guest, an uploaded file to the tenant its name carries.
import { NextResponse } from 'next/server'

import type { pveFetch } from '@/lib/proxmox/client'
import { volumeOwner } from '@/lib/proxmox/volumeOwnership'
import type { InfraScope } from '@/lib/tenant/infraScope'

import { splitVolume } from './fileRestoreScope'
import { tenantGuestVisibility } from './guestScope'
import { readTenantBackup } from './restoreGuard'
import { loadTenantSlugs, resolveUploadOwner } from './scope'

const NAMED_FILE_RE = /^(?:iso|import|vztmpl|snippets)\//

export interface TenantVolume {
  tenantId: string
  connectionId: string
  conn: Parameters<typeof pveFetch>[0]
  /** The caller's infrastructure scope, over all of its vDCs. */
  infra: InfraScope
  node: string
  storage: string
  volid: string
}

const refused = () => NextResponse.json({ error: 'Volume not accessible' }, { status: 403 })

/**
 * The answer to a vDC tenant that would delete a volume which is not its own,
 * null when it may, and for the provider and MSP tenants. The storage itself
 * is judged by guardTenantStorageWrite.
 */
export async function tenantVolumeRefusal(v: TenantVolume): Promise<Response | null> {
  if (v.infra.kind !== 'iaas') return null
  const nodes = v.infra.vdcScope.nodesByConnection?.get(v.connectionId)
  if (nodes && nodes.size > 0 && !nodes.has(v.node)) return NextResponse.json({ error: 'Node not accessible' }, { status: 403 })

  const { prefix, path } = splitVolume(v.volid)
  if (prefix !== v.storage) return refused()

  if (NAMED_FILE_RE.test(path)) {
    // Longest-slug ownership: `custom-acme-prod-x` is acme-prod's, not acme's.
    const { mine, all } = await loadTenantSlugs(v.tenantId)
    const owner = resolveUploadOwner(path, all)
    return owner.kind === 'tenant' && owner.slug === mine ? null : refused()
  }

  if (path.startsWith('backup/')) {
    const backup = await readTenantBackup({
      tenantId: v.tenantId, connectionId: v.connectionId, conn: v.conn, infra: v.infra, node: v.node, archive: v.volid,
    })
    if (backup === 'unreadable') {
      return NextResponse.json({ error: 'Unable to verify this backup right now. Please retry in a moment.' }, { status: 503 })
    }
    return backup === 'foreign' ? refused() : null
  }

  const owner = volumeOwner(v.volid, 'attach')
  if (typeof owner !== 'object') return refused()
  const visible = await tenantGuestVisibility(v.tenantId, v.conn, v.connectionId, { infra: v.infra })
  if (visible instanceof Response) return visible
  return visible.has(null, owner.vmid) ? null : refused()
}
