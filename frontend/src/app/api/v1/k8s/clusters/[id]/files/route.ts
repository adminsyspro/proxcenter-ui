export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requirePodAccess } from '@/lib/k8s/podAccess/gate'
import { listDirectory } from '@/lib/k8s/podAccess/files'
import { filesFailure, filesQuery } from '@/lib/k8s/podAccess/filesRoute'
import { audit } from '@/lib/audit'

type Ctx = { params: Promise<{ id: string }> }

/** A directory of a container, read through exec: entries, directories first, 1,000 at most. */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const q = filesQuery(req)
  if (!q.ok) return q.response
  const access = await requirePodAccess(id, q.target.namespace)
  if (!access.ok) return access.response
  const r = await listDirectory(access.credential, q.target, q.path)
  await audit({
    action: 'read',
    category: 'k8s',
    resourceType: 'kubernetesPodFiles',
    resourceId: `${id}/${q.target.namespace}/${q.target.pod}`,
    resourceName: q.target.pod,
    status: r.ok ? 'success' : 'failure',
    details: { cluster: access.clusterName, namespace: q.target.namespace, container: q.target.container, path: q.path, ...(r.ok ? { entries: r.entries.length } : { error: r.error }) },
  })
  if (!r.ok) return filesFailure(r.error)
  return NextResponse.json({ path: q.path, entries: r.entries, truncated: r.truncated })
}
