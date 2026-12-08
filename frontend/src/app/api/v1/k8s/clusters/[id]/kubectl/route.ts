export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { runKubectl } from '@/lib/k8s/kubectl'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const MAX_COMMAND = 4096
const NAMESPACE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/**
 * Runs one kubectl command line on the cluster (k8s.manage), in the
 * orchestrator: reads, and the writes the explorer offers. Every command is
 * audited with its exit code. A line refused before running answers 400 with
 * the orchestrator's code and message; a command that ran answers 200 with
 * its output and exit code, failed or not.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const command = typeof body?.command === 'string' ? body.command.trim() : ''
  const namespace = typeof body?.namespace === 'string' && body.namespace ? body.namespace : undefined
  if (!command || command.length > MAX_COMMAND || (namespace && (namespace.length > 63 || !NAMESPACE.test(namespace)))) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  }
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response

  const r = await runKubectl(id, access.credential, command, namespace)
  await audit({
    action: 'execute',
    category: 'k8s',
    resourceType: 'kubernetesCluster',
    resourceId: id,
    resourceName: access.clusterName,
    status: r.ok && r.value.exitCode === 0 ? 'success' : 'failure',
    details: {
      command,
      ...(namespace ? { namespace } : {}),
      ...(r.ok ? { exitCode: r.value.exitCode, ...(r.value.timedOut ? { timedOut: true } : {}) } : { error: r.code }),
    },
  })
  if (!r.ok) return NextResponse.json({ error: r.code, message: r.error }, { status: r.status })
  return NextResponse.json(r.value)
}

// Closed to API tokens, like the guests' consoles: the UI's session only. The
// handler audits each command itself; withAudit covers a refusal before it.
export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', action: 'execute', resourceParam: 'id' }, handlePost)
