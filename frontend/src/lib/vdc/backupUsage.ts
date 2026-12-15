// src/lib/vdc/backupUsage.ts
// The backup quota of a vDC (maxBackups): the PBS backups whose backup-id is
// a guest of the vDC pool, across every PBS binding of the vDC. The usage
// display (refreshVdcUsage) and the checks before a backup share this count.
// Scheduled runs are executed by Proxmox alone and are never blocked here.
import { NextResponse } from 'next/server'

import { decryptSecret } from '@/lib/crypto/secret'
import { prisma } from '@/lib/db/prisma'
import { pveFetch } from '@/lib/proxmox/client'
import { pbsFetch } from '@/lib/proxmox/pbs-client'

import { resolveVdcForTenant } from './quota'
import { QuotaUnverifiableError } from './quotaErrors'
import { quotaUnverifiableResponse } from './quotaHttp'
import { TLS_TRUST_SELECT, tlsTrustFromRow, type TlsTrust } from '@/lib/proxmox/tlsTrust'

type PbsCreds = { baseUrl: string; apiToken: string; insecureDev: boolean; tls: TlsTrust | null }

async function pbsCredentials(pbsId: string): Promise<PbsCreds | null> {
  const row = await prisma.connection.findUnique({
    where: { id: pbsId },
    select: { baseUrl: true, apiTokenEnc: true, insecureTLS: true, ...TLS_TRUST_SELECT },
  })
  if (!row?.apiTokenEnc || !row?.baseUrl) return null

  return { baseUrl: row.baseUrl, apiToken: decryptSecret(row.apiTokenEnc), insecureDev: !!row.insecureTLS, tls: tlsTrustFromRow(row) }
}

async function countLocation(creds: PbsCreds, datastore: string, namespace: string, vmids: ReadonlySet<string>): Promise<number> {
  const nsParam = namespace ? `?ns=${encodeURIComponent(namespace)}` : ''
  const snaps = await pbsFetch<any[]>(creds, `/admin/datastore/${encodeURIComponent(datastore)}/snapshots${nsParam}`)
  if (!Array.isArray(snaps)) return 0

  return snaps.filter(snap => vmids.has(String(snap?.['backup-id'] ?? ''))).length
}

/**
 * Backups of `vmids` on the PBS bindings of the vDC. `complete` is false as
 * soon as one PBS or one datastore could not be read; a vDC with no binding
 * counts 0, complete.
 */
export async function countVdcBackups(vdcId: string, vmids: ReadonlySet<string>): Promise<{ count: number; complete: boolean }> {
  if (vmids.size === 0) return { count: 0, complete: true }

  const bindings = await prisma.vdcPbsNamespace.findMany({
    where: { vdcId },
    select: { pbsConnectionId: true, datastore: true, namespace: true },
  })

  // One credential lookup per PBS, then every datastore of it.
  const byPbs = new Map<string, Array<{ datastore: string; namespace: string }>>()
  for (const b of bindings) {
    const list = byPbs.get(b.pbsConnectionId) ?? []
    list.push({ datastore: b.datastore, namespace: b.namespace })
    byPbs.set(b.pbsConnectionId, list)
  }

  const perPbs = await Promise.all([...byPbs.entries()].map(async ([pbsId, locations]) => {
    let creds: PbsCreds | null
    try {
      creds = await pbsCredentials(pbsId)
    } catch (err: any) {
      console.warn(`[vdc] PBS connection ${pbsId} skipped while counting backups: ${err?.message ?? err}`)
      return { count: 0, complete: false }
    }
    if (creds === null) return { count: 0, complete: false }
    const pbs = creds

    const counts = await Promise.all(locations.map(async loc => {
      try {
        return await countLocation(pbs, loc.datastore, loc.namespace, vmids)
      } catch (err: any) {
        console.warn(`[vdc] PBS snapshot list failed for ${pbsId}/${loc.datastore} ns="${loc.namespace}": ${err?.message ?? err}`)
        return null
      }
    }))

    return {
      count: counts.reduce<number>((acc, n) => acc + (n ?? 0), 0),
      complete: counts.every(n => n !== null),
    }
  }))

  return {
    count: perPbs.reduce((acc, p) => acc + p.count, 0),
    complete: perPbs.every(p => p.complete),
  }
}

/** Whether `adding` more backups fit under `maxBackups`. Throws QuotaUnverifiableError on an incomplete count. */
export async function checkVdcBackupQuota(
  vdcId: string,
  maxBackups: number | null,
  vmids: ReadonlySet<string>,
  adding: number,
): Promise<{ allowed: boolean; violations: string[] }> {
  if (maxBackups === null) return { allowed: true, violations: [] }

  const { count, complete } = await countVdcBackups(vdcId, vmids)
  if (!complete) throw new QuotaUnverifiableError()
  if (count + adding > maxBackups) {
    return { allowed: false, violations: [`Backups: ${count}/${maxBackups} used, +${adding} requested exceeds quota`] }
  }

  return { allowed: true, violations: [] }
}

/**
 * The refusal of a backup a tenant starts by hand (vzdump, a job's run now):
 * 409 past maxBackups, 503 when the quota cannot be verified, null when it
 * fits, when the caller has no vDC on the connection (provider, MSP), or
 * when `storage`, the destination, is not a backup server of the vDC.
 */
export async function vdcBackupQuotaRefusal(
  tenantId: string,
  connectionId: string,
  conn: unknown,
  adding: number,
  storage?: string,
): Promise<NextResponse | null> {
  try {
    const vdc = await resolveVdcForTenant(tenantId, connectionId)
    const maxBackups = vdc?.quota?.maxBackups ?? null
    if (!vdc || maxBackups === null) return null

    // The quota counts the backups held on the backup servers of the vDC. A
    // backup sent elsewhere (a file storage of the vDC) is neither counted
    // nor blocked.
    if (storage !== undefined) {
      const pbsStorages = await prisma.vdcPbsPveStorage.findMany({
        where: { pveConnectionId: connectionId, vdcPbsNamespace: { vdcId: vdc.vdcId } },
        select: { pveStorageName: true },
      })
      if (!pbsStorages.some(row => row.pveStorageName === storage)) return null
    }

    let members: any[]
    try {
      const pool = await pveFetch<{ members?: any[] }>(conn as any, `/pools/${encodeURIComponent(vdc.poolName)}`)
      members = pool?.members ?? []
    } catch (err: any) {
      console.warn(`[vdc/quota] Failed to fetch pool "${vdc.poolName}" for the backup quota: ${err?.message}`)
      throw new QuotaUnverifiableError()
    }
    const vmids = new Set(members.filter(m => m?.type === 'qemu' || m?.type === 'lxc').map(m => String(m.vmid)))

    const check = await checkVdcBackupQuota(vdc.vdcId, maxBackups, vmids, adding)
    if (check.allowed) return null

    return NextResponse.json({ error: 'Quota exceeded', violations: check.violations }, { status: 409 })
  } catch (e) {
    const unverifiable = quotaUnverifiableResponse(e)
    if (unverifiable) return unverifiable
    throw e
  }
}
