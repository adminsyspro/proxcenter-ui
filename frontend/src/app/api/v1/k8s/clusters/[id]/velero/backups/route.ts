export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { createBackup, getBackup, listNamespaceNames, requestBackupDeletion } from '@/lib/k8s/velero/ops'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { namespacesOf, requireOurVelero, stampedName, validName, validRetentionDays, veleroAccess, writeFailure } from '../shared'

type Ctx = { params: Promise<{ id: string }> }

const RUNNING = new Set(['New', 'InProgress', 'WaitingForPluginOperations', 'WaitingForPluginOperationsPartiallyFailed', 'Finalizing', 'FinalizingPartiallyFailed', 'Deleting'])

/** A backup now ({ namespaces, retentionDays }) of namespaces the cluster has, their volumes by file. */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const r = await veleroAccess(id, PERMISSIONS.K8S_MANAGE, [PERMISSIONS.BACKUP_VIEW])
  if (r.denied) return r.denied
  const { clusterName, input } = r.access!
  const refused = await requireOurVelero(input)
  if (refused) return refused
  const body = await req.json().catch(() => null)
  const existing = await listNamespaceNames(input)
  if (!existing.ok) return NextResponse.json({ error: 'cluster_unreachable' }, { status: 502 })
  const namespaces = namespacesOf(body?.namespaces, existing.value!)
  if (!namespaces || !validRetentionDays(body?.retentionDays)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const name = stampedName('pxc')
  const created = await createBackup(input, { name, namespaces, ttlHours: body.retentionDays * 24 })
  await audit({
    action: 'create', category: 'k8s', resourceType: 'kubernetesVeleroBackup', resourceId: id, resourceName: clusterName,
    status: created.ok ? 'success' : 'failure', details: { backup: name, namespaces, retentionDays: body.retentionDays, ...(created.ok ? {} : { error: created.errorCode }) },
  })
  if (!created.ok) return writeFailure(created.errorCode)
  return NextResponse.json({ name }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesVeleroBackup', resourceParam: 'id' }, handlePost)

/** Deletes a backup the cluster lists (?name=), its data on the storage included. Needs backup.delete. */
async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const r = await veleroAccess(id, PERMISSIONS.K8S_MANAGE, [PERMISSIONS.BACKUP_DELETE])
  if (r.denied) return r.denied
  const { clusterName, input } = r.access!
  const name = new URL(req.url).searchParams.get('name') ?? ''
  if (!validName(name)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const refused = await requireOurVelero(input)
  if (refused) return refused
  const backup = await getBackup(input, name)
  if (!backup.ok) return NextResponse.json({ error: 'cluster_unreachable' }, { status: 502 })
  if (!backup.value) return NextResponse.json({ error: 'backup_not_found' }, { status: 404 })
  // Velero refuses to delete a backup still being taken, or already being deleted.
  if (RUNNING.has(backup.value.phase)) return NextResponse.json({ error: 'backup_busy' }, { status: 409 })
  const asked = await requestBackupDeletion(input, name)
  await audit({
    action: 'delete', category: 'k8s', resourceType: 'kubernetesVeleroBackup', resourceId: id, resourceName: clusterName,
    status: asked.ok ? 'success' : 'failure', details: { backup: name, ...(asked.ok ? {} : { error: asked.errorCode }) },
  })
  if (!asked.ok) return writeFailure(asked.errorCode)
  return NextResponse.json({ deleting: true }, { status: 202 })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesVeleroBackup', resourceParam: 'id' }, handleDelete)
