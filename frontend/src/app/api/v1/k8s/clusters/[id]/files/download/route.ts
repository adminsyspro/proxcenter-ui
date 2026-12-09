export const runtime = 'nodejs'

import { requirePodAccess } from '@/lib/k8s/podAccess/gate'
import { readFile } from '@/lib/k8s/podAccess/files'
import { filesFailure, filesQuery } from '@/lib/k8s/podAccess/filesRoute'
import { audit } from '@/lib/audit'

type Ctx = { params: Promise<{ id: string }> }

/** The file's name for Content-Disposition: its last segment, ASCII-safe, with the UTF-8 form beside it. */
function disposition(path: string): string {
  const name = path.split('/').pop() || 'file'
  const ascii = name.replaceAll(/[^\x20-\x7e]/g, '_').replaceAll(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/** A file of a container, read through exec, 20 MB at most. */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const q = filesQuery(req)
  if (!q.ok) return q.response
  const access = await requirePodAccess(id, q.target.namespace)
  if (!access.ok) return access.response
  const r = await readFile(access.credential, q.target, q.path)
  await audit({
    action: 'export',
    category: 'k8s',
    resourceType: 'kubernetesPodFiles',
    resourceId: `${id}/${q.target.namespace}/${q.target.pod}`,
    resourceName: q.target.pod,
    status: r.ok ? 'success' : 'failure',
    details: { cluster: access.clusterName, namespace: q.target.namespace, container: q.target.container, path: q.path, ...(r.ok ? { bytes: r.content.length } : { error: r.error }) },
  })
  if (!r.ok) return filesFailure(r.error)
  return new Response(new Uint8Array(r.content), {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': disposition(q.path),
      'Content-Length': String(r.content.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
