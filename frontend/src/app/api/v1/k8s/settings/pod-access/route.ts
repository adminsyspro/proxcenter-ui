// GET /api/v1/k8s/settings/pod-access  { enabled }
// PUT /api/v1/k8s/settings/pod-access  { enabled }
//
// The platform switch of the pods' terminal and files. Provider tenant only
// (another tenant gets a 404), Kubernetes feature, admin.settings.view to
// read, admin.settings to change.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { DEFAULT_TENANT_ID, getCurrentTenantId } from '@/lib/tenant'
import { isPodAccessEnabled, setPodAccessEnabled } from '@/lib/k8s/podAccess/settings'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { platformChanged } from '@/lib/k8s/userAccess/hooks'

async function providerOnly(permission: string): Promise<Response | null> {
  const denied = await requireK8sTenantPermission(permission)
  if (denied) return denied
  if ((await getCurrentTenantId()) !== DEFAULT_TENANT_ID) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return null
}

export async function GET() {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS_VIEW); if (denied) return denied
  return NextResponse.json({ enabled: await isPodAccessEnabled() })
}

async function handlePut(req: Request) {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS); if (denied) return denied
  const body = await req.json().catch(() => null)
  if (typeof body?.enabled !== 'boolean') return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  const before = await isPodAccessEnabled()
  await setPodAccessEnabled(body.enabled)
  // Writing with a personal kubeconfig is opening shells too: the levels follow the switch.
  if (before !== body.enabled) await platformChanged()
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesSettings', resourceId: 'podAccess', resourceName: 'podAccess',
    status: 'success', details: { from: before, to: body.enabled },
  })
  return NextResponse.json({ enabled: body.enabled })
}

export const PUT = withAudit({ category: 'k8s', action: 'update', resourceType: 'kubernetesSettings' }, handlePut)
