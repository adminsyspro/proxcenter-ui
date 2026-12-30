export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { namespaceInScope } from '@/lib/k8s/namespaceScope'
import { listResources, getResource, credToInput } from '@/lib/k8s/orchestrator'
import { getCustomObject, listCustomObjects, parseCustomKind } from '@/lib/k8s/server/customResources'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { listAcross, namespaceTarget } from '@/lib/k8s/projects/scopedList'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { validObjectRef } from '@/lib/k8s/objectRef'

type Ctx = { params: Promise<{ id: string }> }

const failure = (code: string | undefined) => {
  if (code === 'not_found') return NextResponse.json({ error: 'not found' }, { status: 404 })
  if (code === 'forbidden') return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  return NextResponse.json({ error: 'cluster unreachable' }, { status: 502 })
}

/** What a project member is refused: a namespace outside its projects, or an object of the whole cluster. */
const outOfProject = () => NextResponse.json({ error: 'forbidden' }, { status: 403 })

/**
 * Lists a kind, or reads one object. A project member reads the namespaces
 * of its projects only: namespaced kinds in them, the Namespace objects
 * themselves, never another cluster-wide kind (nodes, volumes, classes...).
 */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  const scope = gate.scope

  const sp = new URL(req.url).searchParams
  const kind = sp.get('kind') || ''
  const namespace = sp.get('namespace') || undefined
  const name = sp.get('name') || undefined
  // A "/" in either would walk the API tree with ProxCenter's identity.
  if (!validObjectRef(namespace, name)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  // A custom resource: "cr:<group>/<version>/<plural>", as the CRD list gives it.
  if (parseCustomKind(kind)) {
    const input = credToInput({ clusterId: id, credentialVersion: gate.cluster.credentialVersion, cred: gate.credential })
    if (name) {
      if (!scope.all && !namespaceInScope(scope, namespace)) return outOfProject()
      const r = await getCustomObject(input, kind, namespace, name)
      if (!r.ok) return failure(r.errorCode)
      // A cluster-scoped object answers whatever namespace is asked: not a project's.
      if (!scope.all && !namespaceInScope(scope, r.value?.ref.namespace)) return outOfProject()
      return NextResponse.json({ detail: r.value ?? null })
    }
    const target = namespaceTarget(scope, namespace)
    if (target.denied) return outOfProject()
    const r = target.all
      ? await listCustomObjects(input, kind, namespace)
      : await listAcross(scope, target.namespaces, ns => listCustomObjects(input, kind, ns))
    return r.ok ? NextResponse.json(r.value) : failure(r.errorCode)
  }
  const meta = kindByApiKind(kind)
  if (!meta) return NextResponse.json({ error: 'unknown or unsupported kind' }, { status: 400 })
  const base = { clusterId: id, credentialVersion: gate.cluster.credentialVersion, cred: gate.credential }
  const isNamespaceKind = kind === 'namespace'
  if (!scope.all && meta.scope === 'cluster' && !isNamespaceKind) return outOfProject()

  if (name) {
    if (meta.scope === 'namespaced' && !namespace) {
      return NextResponse.json({ error: 'namespace required for namespaced detail' }, { status: 400 })
    }
    if (!scope.all && !namespaceInScope(scope, isNamespaceKind ? name : namespace)) return outOfProject()
    const r = await getResource({ ...base, kind, namespace, name })
    // The object is gone or refused: say so, the drawer tells these apart from an unreachable cluster.
    if (!r.ok && r.error === 'not_found') return NextResponse.json({ error: 'not found' }, { status: 404 })
    if (!r.ok && r.error === 'forbidden') return NextResponse.json({ error: 'forbidden' }, { status: 403 })
    if (!r.ok) return NextResponse.json({ error: 'cluster unreachable' }, { status: 502 })
    return NextResponse.json(r.value, { status: 200 })
  }

  if (!scope.all && isNamespaceKind) {
    const r = await listResources({ ...base, kind })
    if (!r.ok || !r.value) return NextResponse.json({ error: 'cluster unreachable' }, { status: 502 })
    return NextResponse.json({ ...r.value, items: r.value.items.filter(i => scope.namespaces.has(i.name)) }, { status: 200 })
  }
  const target = namespaceTarget(scope, namespace)
  if (target.denied) return outOfProject()
  const r = target.all
    ? await listResources({ ...base, kind, namespace })
    : await listAcross(scope, target.namespaces, ns => listResources({ ...base, kind, namespace: ns }))
  if (!r.ok) return NextResponse.json({ error: 'cluster unreachable' }, { status: 502 })
  return NextResponse.json(r.value, { status: 200 })
}

export const GET = withPublicApiGuard("k8s-cluster-resources", handleGet)
