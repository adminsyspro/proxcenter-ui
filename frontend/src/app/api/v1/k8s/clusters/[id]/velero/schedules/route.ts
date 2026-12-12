export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { deleteSchedule, listNamespaceNames, listSchedules, upsertSchedule } from '@/lib/k8s/velero/ops'
import { validCron } from '@/lib/k8s/etcd/settings'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { namespacesOf, requireOurVelero, validName, validRetentionDays, veleroAccess } from '../shared'
import { trimChar, trimEndChar } from '@/lib/trimChars'

type Ctx = { params: Promise<{ id: string }> }

/** "Shop daily" → "pxc-shop-daily": the Velero name of a schedule, a DNS label. */
export function scheduleName(label: unknown): string | null {
  if (typeof label !== 'string') return null
  if (label.startsWith('pxc-') && validName(label)) return label
  const slug = trimChar(label.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-'), '-')
  const name = trimEndChar(`pxc-${slug}`.slice(0, 63), '-')
  return slug && validName(name) ? name : null
}

/** Creates (`create`: refused when the name is taken) or changes a schedule ({ name, cron, namespaces, retentionDays, paused }). */
async function handlePut(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const r = await veleroAccess(id, PERMISSIONS.K8S_MANAGE, [PERMISSIONS.BACKUP_VIEW])
  if (r.denied) return r.denied
  const { clusterName, input } = r.access!
  const refused = await requireOurVelero(input)
  if (refused) return refused
  const body = await req.json().catch(() => null)
  const existing = await listNamespaceNames(input)
  if (!existing.ok) return NextResponse.json({ error: 'cluster_unreachable' }, { status: 502 })
  const name = scheduleName(body?.name)
  const namespaces = namespacesOf(body?.namespaces, existing.value!)
  if (!name || !validCron(body?.cron) || !namespaces || !validRetentionDays(body?.retentionDays)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  // A new schedule never replaces one of the same name.
  if (body.create === true) {
    const current = await listSchedules(input)
    if (!current.ok) return NextResponse.json({ error: 'cluster_unreachable' }, { status: 502 })
    if (current.value!.some(x => x.name === name)) return NextResponse.json({ error: 'schedule_exists' }, { status: 409 })
  }
  const cron = body.cron.trim().split(/\s+/).join(' ')
  const saved = await upsertSchedule(input, { name, cron, namespaces, ttlHours: body.retentionDays * 24, paused: body.paused === true })
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesVeleroSchedule', resourceId: id, resourceName: clusterName,
    status: saved.ok ? 'success' : 'failure', details: { schedule: name, cron, namespaces, retentionDays: body.retentionDays, paused: body.paused === true, ...(saved.ok ? {} : { error: saved.errorCode }) },
  })
  if (!saved.ok) return NextResponse.json({ error: saved.errorCode === 'conflict' ? 'conflict' : 'cluster_unreachable' }, { status: saved.errorCode === 'conflict' ? 409 : 502 })
  return NextResponse.json({ name })
}

export const PUT = withAudit({ category: 'k8s', resourceType: 'kubernetesVeleroSchedule', resourceParam: 'id' }, handlePut)

/** Deletes a schedule (?name=); the backups it took stay until they expire. */
async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const r = await veleroAccess(id, PERMISSIONS.K8S_MANAGE, [PERMISSIONS.BACKUP_VIEW])
  if (r.denied) return r.denied
  const { clusterName, input } = r.access!
  const name = new URL(req.url).searchParams.get('name') ?? ''
  if (!validName(name)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const refused = await requireOurVelero(input)
  if (refused) return refused
  const deleted = await deleteSchedule(input, name)
  await audit({
    action: 'delete', category: 'k8s', resourceType: 'kubernetesVeleroSchedule', resourceId: id, resourceName: clusterName,
    status: deleted.ok ? 'success' : 'failure', details: { schedule: name, ...(deleted.ok ? {} : { error: deleted.errorCode }) },
  })
  if (!deleted.ok) return NextResponse.json({ error: deleted.errorCode === 'not_found' ? 'schedule_not_found' : 'cluster_unreachable' }, { status: deleted.errorCode === 'not_found' ? 404 : 502 })
  return NextResponse.json({ deleted: true })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesVeleroSchedule', resourceParam: 'id' }, handleDelete)
