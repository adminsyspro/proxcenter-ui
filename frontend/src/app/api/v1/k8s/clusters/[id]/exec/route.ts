export const runtime = 'nodejs'

import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { CoreV1Api } from '@kubernetes/client-node'
import { getPrincipal } from '@/lib/auth/principal'
import { requirePodAccess } from '@/lib/k8s/podAccess/gate'
import { parsePodTarget, parseShell } from '@/lib/k8s/podAccess/target'
import { pinApiServer, execPath } from '@/lib/k8s/podAccess/endpoint'
import { putExecConnection, registerSession } from '@/lib/k8s/podAccess/sessions'
import { runInPod } from '@/lib/k8s/podAccess/podExec'
import { buildKubeClient, splitCertKeyPem } from '@/lib/k8s/server/client'
import { classifyK8sError } from '@/lib/k8s/server/errors'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { createConsoleGrant } from '@/lib/console/rightsCheck'

type Ctx = { params: Promise<{ id: string }> }

const STATUS_BY_ERROR: Record<string, number> = { not_found: 404, forbidden: 403, auth_failed: 502, unreachable: 502, config: 502 }

/** The container is running in the pod, or why not. */
async function checkContainer(input: Parameters<typeof buildKubeClient>[0], namespace: string, pod: string, container: string): Promise<string | null> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return 'config'
  try {
    const p: any = await built.makeApiClient(CoreV1Api).readNamespacedPod({ name: pod, namespace })
    const status = (p?.status?.containerStatuses ?? []).find((c: any) => c?.name === container)
    if (!(p?.spec?.containers ?? []).some((c: any) => c?.name === container)) return 'container_not_found'
    if (!status?.state?.running) return 'container_not_running'
    return null
  } catch (e) {
    return classifyK8sError(e)
  }
}

/**
 * Opens a terminal in a container: checks it runs, resolves the API server
 * under the SSRF policy, then keeps a single-use session for ws-proxy. The
 * answer carries only its id; the credential stays on the server side.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = await req.json().catch(() => null)
  const target = parsePodTarget(body ?? {})
  const shell = parseShell(body?.shell)
  if (!target || !shell) return NextResponse.json({ error: 'invalid_target' }, { status: 400 })
  const access = await requirePodAccess(id, target.namespace)
  if (!access.ok) return access.response

  const refused = await checkContainer(access.input, target.namespace, target.pod, target.container)
  if (refused) {
    const status = refused.startsWith('container_') ? 409 : STATUS_BY_ERROR[refused] ?? 502
    return NextResponse.json({ error: refused }, { status: refused === 'container_not_found' ? 404 : status })
  }
  const cred = access.credential
  // A distroless image has no shell: say so here rather than after the terminal opens on an exec error.
  const probe = await runInPod(cred, target, [shell, '-c', 'exit 0'], { maxBytes: 1, timeoutMs: 10_000 })
  if (probe.exitCode !== 0) {
    const missing = /executable file not found|no such file or directory/i.test(probe.failure ?? '')
    return NextResponse.json({ error: missing ? 'shell_not_found' : 'unreachable', shell }, { status: missing ? 409 : 502 })
  }
  const pinned = await pinApiServer(cred.apiServerUrl, cred.tlsServerName)
  if (!pinned.ok) return NextResponse.json({ error: pinned.error }, { status: pinned.error === 'blocked' ? 403 : 502 })
  // The rights are read again while the terminal stays open (roadmap#298): a
  // caller with no server-side session to check them against gets none.
  const grant = await createConsoleGrant(req, { kind: 'pod', clusterId: id, namespace: target.namespace, pod: target.pod })
  if (!grant) return NextResponse.json({ error: 'session_not_valid' }, { status: 401 })

  const principal = (await getPrincipal()).principal
  const auditKey = randomUUID()
  const keys = cred.credentialType === 'client_cert' ? splitCertKeyPem(cred.credential) : null
  const sessionId = putExecConnection({
    endpoint: pinned.value,
    path: execPath(pinned.value.basePath, target, [shell], { tty: true, stdin: true }),
    ...(cred.caDataPem ? { caData: cred.caDataPem } : {}),
    ...(keys ? { certData: keys.certPem, keyData: keys.keyPem } : { token: cred.credential }),
    insecure: !!cred.insecureSkipTlsVerify,
    userKey: principal?.userId ?? 'anonymous',
    auditKey,
    grant,
  })
  const session = {
    tenantId: access.tenantId,
    ...(principal?.userId ? { userId: principal.userId } : {}),
    ...(principal?.userEmail ? { userEmail: principal.userEmail } : {}),
    clusterId: id,
    clusterName: access.clusterName,
    target,
    shell,
    openedAt: Date.now(),
  }
  registerSession(auditKey, session)
  await audit({
    action: 'console.open',
    category: 'k8s',
    resourceType: 'kubernetesPod',
    resourceId: `${id}/${target.namespace}/${target.pod}`,
    resourceName: target.pod,
    status: 'success',
    details: { cluster: access.clusterName, namespace: target.namespace, container: target.container, shell },
  })
  return NextResponse.json({ sessionId, target, shell })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesPod', action: 'console.open' }, handlePost)
