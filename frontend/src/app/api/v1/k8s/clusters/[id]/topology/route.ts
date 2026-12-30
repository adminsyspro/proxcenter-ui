export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { getClusterTopology } from '@/lib/k8s/server/topology'
import { fetchStoredEvents } from '@/lib/k8s/storedEvents'
import { validObjectRef } from '@/lib/k8s/objectRef'

/** The warnings counted on the cards: those of the last hour, from the history the orchestrator stores. */
const WARNINGS_WINDOW_MS = 3_600_000

type Ctx = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id)
  if (!gate.ok) return gate.response

  const nsParam = new URL(req.url).searchParams.get('namespace')
  const namespace = nsParam === 'all' ? null : (nsParam || null)
  if (!validObjectRef(namespace, undefined)) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const until = new Date()
  const since = new Date(until.getTime() - WARNINGS_WINDOW_MS)
  // Read while the cluster is listed; the stored history adds no load on the cluster.
  const warnings = Promise.resolve(fetchStoredEvents(id, since.toISOString(), until.toISOString(), namespace ?? undefined))
    .then(r => (r?.ok ? r.entries : []))
    .catch(() => [])

  const r = await getClusterTopology({
    clusterId: id,
    credentialVersion: gate.cluster.credentialVersion,
    cred: gate.credential,
    tenantId: gate.tenantId,
    namespace,
    proxmoxConnectionId: gate.cluster.proxmoxConnectionId ?? null,
    warnings,
  })

  if (!r.ok) return NextResponse.json({ error: 'cluster unreachable' }, { status: 502 })
  return NextResponse.json(r.value, { status: 200 })
}
