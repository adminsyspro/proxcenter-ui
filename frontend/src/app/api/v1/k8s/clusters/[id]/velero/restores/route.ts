export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { createRestore, getBackup } from '@/lib/k8s/velero/ops'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { requireOurVelero, reservedNamespace, stampedName, validName, veleroAccess, writeFailure } from '../shared'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Restores namespaces of a backup the cluster lists ({ backup, namespaces,
 * mapping, confirm }), under new names when mapped. Velero skips what
 * already exists, overwrites nothing. Needs backup.restore and the backup's
 * name typed again.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const r = await veleroAccess(id, PERMISSIONS.K8S_MANAGE, [PERMISSIONS.BACKUP_RESTORE])
  if (r.denied) return r.denied
  const { clusterName, input } = r.access!
  const body = await req.json().catch(() => null)
  const backupName = body?.backup
  if (!validName(backupName) || body?.confirm !== backupName) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const refused = await requireOurVelero(input)
  if (refused) return refused
  const found = await getBackup(input, backupName)
  if (!found.ok) return NextResponse.json({ error: 'cluster_unreachable' }, { status: 502 })
  const backup = found.value
  if (!backup) return NextResponse.json({ error: 'backup_not_found' }, { status: 404 })
  if (backup.phase !== 'Completed' && backup.phase !== 'PartiallyFailed') return NextResponse.json({ error: 'backup_not_restorable' }, { status: 409 })

  const asked: unknown[] = Array.isArray(body?.namespaces) ? [...new Set(body.namespaces)] : []
  // A backup of every namespace (none listed) restores any one asked.
  const inBackup = (n: unknown) => validName(n) && (backup.namespaces.length === 0 || backup.namespaces.includes(n))
  if (asked.length === 0 || !asked.every(inBackup)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const namespaces = asked as string[]
  const raw = body?.mapping && typeof body.mapping === 'object' ? (body.mapping as Record<string, unknown>) : {}
  const mapping: Record<string, string> = {}
  for (const [from, to] of Object.entries(raw)) {
    if (to === from || to === '' || to === undefined) continue
    if (!namespaces.includes(from) || !validName(to)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
    mapping[from] = to as string
  }
  // Where each namespace lands: never Velero's nor the system's, never two into one.
  const landing = namespaces.map(n => mapping[n] ?? n)
  if (landing.some(reservedNamespace) || new Set(landing).size !== landing.length) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })

  const name = stampedName('pxc-restore')
  const created = await createRestore(input, { name, backup: backup.name, namespaces, mapping })
  await audit({
    action: 'restore', category: 'k8s', resourceType: 'kubernetesVeleroBackup', resourceId: id, resourceName: clusterName,
    status: created.ok ? 'success' : 'failure', details: { backup: backup.name, restore: name, namespaces, mapping, ...(created.ok ? {} : { error: created.errorCode }) },
  })
  if (!created.ok) return writeFailure(created.errorCode)
  return NextResponse.json({ name }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesVeleroBackup', resourceParam: 'id' }, handlePost)
