// GET /api/v1/k8s/settings  { settings, defaults, min, max }
// PUT /api/v1/k8s/settings  { parallelism, applyTimeoutMinutes, destroyTimeoutMinutes }
//
// How hard a cluster deployment may push Proxmox (resources OpenTofu creates or
// destroys at once) and how long a deployment or a destruction may take. The
// orchestrator keeps them and checks their bounds; deployments started from
// then on use them. Provider tenant only (another tenant gets a 404),
// Kubernetes feature, admin.settings.view to read, admin.settings to change.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { DEFAULT_TENANT_ID, getCurrentTenantId } from '@/lib/tenant'
import { getProvisionSettings, saveProvisionSettings, type ProvisionTuning } from '@/lib/k8s/provisionOrchestrator'
import { orchestratorFailure, failureBody } from '@/lib/k8s/provision/orchestratorStatus'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

async function providerOnly(permission: string): Promise<Response | null> {
  const denied = await requireK8sTenantPermission(permission)
  if (denied) return denied
  if ((await getCurrentTenantId()) !== DEFAULT_TENANT_ID) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  return null
}

function failure(error: string | undefined): Response {
  const f = orchestratorFailure(error)
  return NextResponse.json(failureBody(f), { status: f.status })
}

const FIELDS = ['parallelism', 'applyTimeoutMinutes', 'destroyTimeoutMinutes'] as const

/** The tuning a body carries: three whole numbers, or null. The bounds are the orchestrator's. */
function parseTuning(body: unknown): ProvisionTuning | null {
  if (!body || typeof body !== 'object') return null
  const raw = body as Record<string, unknown>
  if (!FIELDS.every(f => Number.isInteger(raw[f]))) return null
  return { parallelism: raw.parallelism as number, applyTimeoutMinutes: raw.applyTimeoutMinutes as number, destroyTimeoutMinutes: raw.destroyTimeoutMinutes as number }
}

export async function GET() {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS_VIEW); if (denied) return denied
  const r = await getProvisionSettings()
  if (!r.ok) return failure(r.error)
  return NextResponse.json(r.value)
}

async function handlePut(req: Request) {
  const denied = await providerOnly(PERMISSIONS.ADMIN_SETTINGS); if (denied) return denied
  const tuning = parseTuning(await req.json().catch(() => null))
  if (!tuning) return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })

  const before = await getProvisionSettings()
  const r = await saveProvisionSettings(tuning)
  const f = r.ok ? null : orchestratorFailure(r.error)
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesSettings', resourceId: 'provisioning', resourceName: 'provisioning',
    status: f ? 'failure' : 'success',
    details: { from: before.value?.settings ?? null, to: tuning, ...(f ? { error: f.code } : {}) },
  })
  if (f) return NextResponse.json(failureBody(f), { status: f.status })
  return NextResponse.json(r.value)
}

export const PUT = withAudit({ category: 'k8s', action: 'update', resourceType: 'kubernetesSettings' }, handlePut)
