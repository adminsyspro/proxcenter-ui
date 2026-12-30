import { NextResponse } from 'next/server'
import { requireInternalCaller } from '@/lib/internal-auth'
import { endSession } from '@/lib/k8s/podAccess/sessions'
import { audit } from '@/lib/audit'

export const runtime = 'nodejs'

const REASONS = new Set(['client', 'cluster', 'idle', 'max_duration', 'refused', 'error', 'revoked'])
/** Why the rights of a terminal closed as `revoked` were withdrawn (roadmap#298). */
const CAUSES = new Set(['account_disabled', 'tenant_changed', 'session_ended', 'enrollment_required', 'permission_removed', 'namespace_out_of_scope', 'pod_access_disabled', 'cluster_removed', 'invalid'])

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0
}

// Server-to-server: ws-proxy reports the end of a pod terminal session, and
// the closing audit row is written under the opener's name.
export async function POST(req: Request) {
  const denied = requireInternalCaller(req)
  if (denied) return denied
  const body = await req.json().catch(() => ({}))
  const session = typeof body?.auditKey === 'string' ? endSession(body.auditKey) : null
  if (!session) return NextResponse.json({ error: 'unknown session' }, { status: 404 })
  const { target } = session
  await audit({
    action: 'console.close',
    category: 'k8s',
    resourceType: 'kubernetesPod',
    resourceId: `${session.clusterId}/${target.namespace}/${target.pod}`,
    resourceName: target.pod,
    status: body.reason === 'refused' ? 'failure' : 'success',
    tenantId: session.tenantId,
    ...(session.userId ? { userId: session.userId } : {}),
    ...(session.userEmail ? { userEmail: session.userEmail } : {}),
    details: {
      cluster: session.clusterName,
      namespace: target.namespace,
      container: target.container,
      shell: session.shell,
      durationSeconds: Math.round((Date.now() - session.openedAt) / 1000),
      bytesIn: count(body.bytesIn),
      bytesOut: count(body.bytesOut),
      reason: REASONS.has(body.reason) ? body.reason : 'error',
      ...(body.reason === 'revoked' && CAUSES.has(body.cause) ? { cause: body.cause } : {}),
    },
  })
  return NextResponse.json({ ok: true })
}
