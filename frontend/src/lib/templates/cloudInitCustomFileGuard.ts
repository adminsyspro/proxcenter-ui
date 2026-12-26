import { NextResponse } from 'next/server'

import { pveFetch } from '@/lib/proxmox/client'
import { cicustomRefusal } from '@/lib/proxmox/volumeOwnership'
import { isTenantSnippet, loadTenantSlugs } from '@/lib/vdc/scope'

import { cicustomValue, customFileOnNode, customFileStorage, type CustomFileSlot } from './cloudInitCustomFile'

export interface CustomFileCheck {
  /** The caller's tenant when it is a vDC tenant; null for the provider, into a vDC included. */
  fileOwner: string | null
  connectionId: string
  conn: Parameters<typeof pveFetch>[0]
  node: string
  file: string
  slot: CustomFileSlot | undefined
  /** The vDC tenant's readable storages on the connection; null for the provider. */
  tenantStorages: Set<string> | null
  /**
   * The file of the PROVIDER blueprint the deployment comes from. A tenant
   * deploying it gets that exact file even on a storage outside its vDC: the
   * provider chose it for them, as it chooses the CPU model (#893).
   */
  trustedFile: string | null
}

/**
 * Whether a deployment may hand this custom cloud-init file to its guest
 * (roadmap#289). The caller must be able to read the storage (the same rule as
 * `cicustom` on the guest creation route), a vDC tenant only on its own
 * storages and a file placed for it, and the file must be on the target node: Proxmox accepts a missing
 * one but then cannot build the cloud-init drive, and the guest never starts.
 */
export async function customFileRefusal(check: CustomFileCheck): Promise<NextResponse | null> {
  const { fileOwner, connectionId, conn, node, file, slot, tenantStorages, trustedFile } = check
  const storage = customFileStorage(file)

  if (file !== trustedFile) {
    if (tenantStorages && !tenantStorages.has(storage)) {
      return NextResponse.json({ error: `Storage "${storage}" is not authorised for this tenant.` }, { status: 403 })
    }
    if (fileOwner !== null) {
      const slugs = await loadTenantSlugs(fileOwner)
      if (!isTenantSnippet(file.slice(storage.length + 1), slugs)) {
        return NextResponse.json({ error: `The cloud-init file "${file}" is not one of your files. Your provider names yours custom-${slugs.mine}-<name>.` }, { status: 403 })
      }
    }
    const denied = await cicustomRefusal(connectionId, cicustomValue(file, slot))
    if (denied) return denied
  }

  const present = await customFileOnNode(path => pveFetch<Array<{ volid?: unknown }>>(conn, path), node, file)
  if (!present) {
    // A tenant is never told where the provider keeps its files, nor the
    // name of the host its guest was placed on.
    if (tenantStorages && !tenantStorages.has(storage)) {
      return NextResponse.json({ error: 'The cloud-init file of this blueprint is not available on the host chosen for this deployment. Contact your provider.' }, { status: 400 })
    }
    // Its own file, on its own storage: still no host name for a vDC tenant.
    if (tenantStorages) {
      return NextResponse.json({ error: `The cloud-init file "${file}" is not available on the host chosen for this deployment.` }, { status: 400 })
    }
    return NextResponse.json(
      { error: `The cloud-init file "${file}" is not on node ${node}. Place it in the snippets folder of storage "${storage}" on that node, or use a shared storage.` },
      { status: 400 },
    )
  }

  return null
}
