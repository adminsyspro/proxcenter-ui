// GET /api/v1/k8s/settings/audit
// PUT /api/v1/k8s/settings/audit
//
// Whether the Kubernetes audit may run the active NodeRestriction test (it
// impersonates a node, which intrusion detection may report). Off by default,
// one choice for the whole installation: provider tenant only (another tenant
// gets a 404), Kubernetes feature, admin.settings.view to read, admin.settings to change.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { DEFAULT_TENANT_ID, getCurrentTenantId } from '@/lib/tenant'
import { getSetting, setSetting } from '@/lib/db/settings'
import { NODE_PROBE_SETTING_KEY } from '@/lib/k8s/server/nodeProbe'
import { clearAuditCache } from '@/lib/k8s/audit/service'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

async function providerOnly(permission: string): Promise<Response | null> {
  const denied = await requireK8sTenantPermission(permission)
  if (denied) return denied
  if ((await getCurrentTenantId()) !== DEFAULT_TENANT_ID) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return null
}

const current = async () => (await getSetting<boolean>(NODE_PROBE_SETTING_KEY)) === true

export async function GET() {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS_VIEW)
  if (denied) return denied
  return NextResponse.json({ nodeRestrictionProbe: await current() })
}

async function handlePut(req: Request) {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS)
  if (denied) return denied
  const body = await req.json().catch(() => null)
  if (typeof body?.nodeRestrictionProbe !== 'boolean') return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  const before = await current()
  await setSetting(NODE_PROBE_SETTING_KEY, DEFAULT_TENANT_ID, body.nodeRestrictionProbe)
  // The cached audits were judged with the former choice.
  clearAuditCache()
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesSettings', resourceId: 'audit', resourceName: 'audit',
    status: 'success',
    details: { from: before, to: body.nodeRestrictionProbe },
  })
  return NextResponse.json({ nodeRestrictionProbe: body.nodeRestrictionProbe })
}

export const PUT = withAudit({ category: 'k8s', action: 'update', resourceType: 'kubernetesSettings' }, handlePut)
