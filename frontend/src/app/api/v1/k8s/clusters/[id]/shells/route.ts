export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { requirePodAccess } from '@/lib/k8s/podAccess/gate'
import { namespaceShells, type ShellState } from '@/lib/k8s/podAccess/shellProbe'
import { parsePodTarget } from '@/lib/k8s/podAccess/target'

type Ctx = { params: Promise<{ id: string }> }

const MAX_PODS = 500

/**
 * Whether the containers of the pods listed have a shell, so that the
 * terminal and the files are offered only where they can open. Same right as
 * the terminal and the files, namespace by namespace; a namespace out of
 * reach is left out. The probe runs `sh -c "exit 0"` once per image.
 */
export async function POST(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = await req.json().catch(() => null)
  const pods: unknown = body?.pods
  if (!Array.isArray(pods) || pods.length > MAX_PODS) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const byNamespace = new Map<string, Set<string>>()
  for (const p of pods) {
    const t = parsePodTarget({ namespace: p?.namespace, pod: p?.pod, container: 'probe' })
    if (!t) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
    byNamespace.set(t.namespace, (byNamespace.get(t.namespace) ?? new Set()).add(t.pod))
  }
  const shells: Record<string, ShellState> = {}
  for (const [namespace, names] of byNamespace) {
    const access = await requirePodAccess(id, namespace)
    if (!access.ok) continue
    Object.assign(shells, await namespaceShells(access, namespace, names))
  }
  return NextResponse.json({ shells })
}
