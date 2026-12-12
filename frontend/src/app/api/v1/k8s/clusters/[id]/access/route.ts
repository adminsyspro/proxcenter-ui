export const runtime = 'nodejs'

// GET /api/v1/k8s/clusters/[id]/access                  the subjects of the cluster's RBAC
// GET /api/v1/k8s/clusters/[id]/access?subject=<key>    what one subject may do
// ?refresh=1 rereads the cluster (not more than once every 10 s). Read only;
// k8s.view on the cluster; session only (not open to API tokens).

import { NextResponse } from 'next/server'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getAccessSnapshot } from '@/lib/k8s/server/access'
import { grantsOf, listSubjects } from '@/lib/k8s/access/model'

type Ctx = { params: Promise<{ id: string }> }

const SUBJECT_KEY_RE = /^(user:|group:|sa:[^/]+\/).+$/

export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id)
  if (!gate.ok) return gate.response

  const sp = new URL(req.url).searchParams
  const subject = sp.get('subject')
  if (subject !== null && !SUBJECT_KEY_RE.test(subject)) return NextResponse.json({ error: 'invalid subject' }, { status: 400 })

  const input = credToInput({ clusterId: id, credentialVersion: gate.cluster.credentialVersion, cred: gate.credential })
  const snapshot = await getAccessSnapshot(input, Date.now(), sp.get('refresh') === '1')
  if ('errorCode' in snapshot) return NextResponse.json({ error: snapshot.errorCode }, { status: 502 })

  const { truncated, refused, failed } = snapshot
  const subjects = listSubjects(snapshot)
  if (subject === null) return NextResponse.json({ subjects, truncated, refused, failed })
  return NextResponse.json({ subject: subjects.find(s => s.key === subject) ?? null, grants: grantsOf(snapshot, subject), truncated, refused, failed })
}

