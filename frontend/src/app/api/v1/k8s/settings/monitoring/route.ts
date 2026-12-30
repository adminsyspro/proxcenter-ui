// GET /api/v1/k8s/settings/monitoring
// PUT /api/v1/k8s/settings/monitoring
//
// Settings of the orchestrator's Kubernetes sweep and its alerts. Provider
// tenant only (another tenant gets a 404), Kubernetes feature,
// admin.settings.view to read, admin.settings to change.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { DEFAULT_TENANT_ID, getCurrentTenantId } from '@/lib/tenant'
import { getMonitoringSettings, saveMonitoringSettings, validMonitoringSettings } from '@/lib/k8s/fleet'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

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
  const r = await getMonitoringSettings()
  if (!r.ok || !r.value) return unavailable()
  return NextResponse.json(r.value)
}

async function handlePut(req: Request) {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS)
  if (denied) return denied
  const body = await req.json().catch(() => null)
  if (!validMonitoringSettings(body)) return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  const settings = {
    enabled: body.enabled, intervalMinutes: body.intervalMinutes, alertsEnabled: body.alertsEnabled, minSeverity: body.minSeverity,
    waitMinutes: body.waitMinutes, certWarnDays: body.certWarnDays, certCritDays: body.certCritDays,
  }
  const before = await getMonitoringSettings()
  const r = await saveMonitoringSettings(settings)
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesSettings', resourceId: 'monitoring', resourceName: 'monitoring',
    status: r.ok ? 'success' : 'failure',
    details: { from: before.value ?? null, to: settings },
  })
  if (!r.ok || !r.value) return unavailable()
  return NextResponse.json(r.value)
}

export const PUT = withAudit({ category: 'k8s', action: 'update', resourceType: 'kubernetesSettings' }, handlePut)
