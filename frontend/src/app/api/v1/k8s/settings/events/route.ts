// GET /api/v1/k8s/settings/events  { retentionDays }
// PUT /api/v1/k8s/settings/events  { retentionDays }
//
// How many days the orchestrator keeps the Kubernetes events it collects for
// the cluster history (1 to 90). Provider tenant only (another tenant gets a
// 404), Kubernetes feature, admin.settings.view to read, admin.settings to change.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { DEFAULT_TENANT_ID, getCurrentTenantId } from '@/lib/tenant'
import { getEventSettings, saveEventSettings } from '@/lib/k8s/storedEvents'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

export const MIN_RETENTION_DAYS = 1
export const MAX_RETENTION_DAYS = 90

async function providerOnly(permission: string): Promise<Response | null> {
  const denied = await requireK8sTenantPermission(permission)
  if (denied) return denied
  if ((await getCurrentTenantId()) !== DEFAULT_TENANT_ID) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return null
}

const unavailable = () => NextResponse.json({ error: 'orchestrator_unavailable' }, { status: 502 })

export async function GET() {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS_VIEW)
  if (denied) return denied
  const r = await getEventSettings()
  if (!r.ok || !r.value) return unavailable()
  return NextResponse.json(r.value)
}

async function handlePut(req: Request) {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS)
  if (denied) return denied
  const body = await req.json().catch(() => null)
  const days = body?.retentionDays
  if (!Number.isInteger(days) || days < MIN_RETENTION_DAYS || days > MAX_RETENTION_DAYS) {
    return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  }
  const before = await getEventSettings()
  const r = await saveEventSettings(days)
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesSettings', resourceId: 'events', resourceName: 'events',
    status: r.ok ? 'success' : 'failure',
    details: { from: before.value?.retentionDays ?? null, to: days },
  })
  if (!r.ok || !r.value) return unavailable()
  return NextResponse.json(r.value)
}

export const PUT = withAudit({ category: 'k8s', action: 'update', resourceType: 'kubernetesSettings' }, handlePut)
