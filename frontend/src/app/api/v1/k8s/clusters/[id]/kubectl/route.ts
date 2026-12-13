export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { getPrincipal } from '@/lib/auth/principal'
import { actAsUser, type Impersonation } from '@/lib/k8s/relay/actAs'
import { runKubectl } from '@/lib/k8s/kubectl'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const MAX_COMMAND = 4096
const NAMESPACE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/**
 * Who the console acts as: with k8s.manage on the whole cluster, ProxCenter's
 * credential (`as` undefined); else, k8s.view on the cluster or in a project,
 * the user itself, Kubernetes then holding it to its role in each namespace.
 */
async function consoleActor(id: string, tenantId: string, cluster: boolean): Promise<{ as?: Impersonation; response?: Response }> {
  if (cluster && !(await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id))) return {}
  const p = await getPrincipal()
  const principal = p.ok ? p.principal : null
  if (principal?.kind !== 'session' || !principal.userId || !principal.userEmail) {
    return { response: NextResponse.json({ error: `Permission denied: ${PERMISSIONS.K8S_MANAGE}` }, { status: 403 }) }
  }
  const r = await actAsUser(tenantId, id, { id: principal.userId, email: principal.userEmail })
  if (!r.ok) return { response: NextResponse.json({ error: r.code }, { status: r.status }) }
  return { as: r.as }
}

/**
 * Runs one kubectl command line on the cluster, in the orchestrator: reads,
 * and the writes the explorer offers. Every command is audited with its exit
 * code. A line refused before running answers 400 with the orchestrator's code
 * and message; a command that ran answers 200 with its output and exit code,
 * failed or not.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const command = typeof body?.command === 'string' ? body.command.trim() : ''
  const namespace = typeof body?.namespace === 'string' && body.namespace ? body.namespace : undefined
  if (!command || command.length > MAX_COMMAND || (namespace && (namespace.length > 63 || !NAMESPACE.test(namespace)))) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  }
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const actor = await consoleActor(id, access.tenantId, access.scope.all)
  if (actor.response) return actor.response

  const r = await runKubectl(id, access.credential, command, namespace, actor.as)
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
      ...(actor.as ? { actingAs: actor.as.user } : {}),
      ...(r.ok ? { exitCode: r.value.exitCode, ...(r.value.timedOut ? { timedOut: true } : {}) } : { error: r.code }),
    },
  })
  if (!r.ok) return NextResponse.json({ error: r.code, message: r.error }, { status: r.status })
  return NextResponse.json(r.value)
}

// Closed to API tokens, like the guests' consoles: the UI's session only. The
// handler audits each command itself; withAudit covers a refusal before it.
export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', action: 'execute', resourceParam: 'id' }, handlePost)
