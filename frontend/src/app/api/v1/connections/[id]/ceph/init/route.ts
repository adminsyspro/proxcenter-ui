import { NextResponse } from 'next/server'

import { withAudit } from '@/lib/audit/withAudit'
import { CEPH_DEPLOYED, isCephDeployed } from '@/lib/ceph/deployedCeph'
import { parseInitBody } from '@/lib/ceph/initForm'
import { cephConnection, checkCephWrite, isClusterNode, provisionError } from '@/lib/ceph/provisionRoute'
import { denyIaasTenantCeph } from '@/lib/ceph/tenantGuard'
import { pveFetch } from '@/lib/proxmox/client'
import { getConnectionOwnerPrisma } from '@/lib/connections/ownerPrisma'
import { PERMISSIONS } from '@/lib/rbac'

export const runtime = 'nodejs'

/*
   Initialization of Ceph on a cluster (ui#1450), through PVE: an API token may
   run `POST /nodes/{n}/ceph/init` (Sys.Modify). It writes the cluster-wide
   /etc/pve/ceph.conf and returns at once; then the first monitor, whose task
   creates the first manager too (PVE/API2/Ceph/MON.pm). The answer is that
   task's UPID, followed by the wizard. Once init went through, the
   connection is flagged as running Ceph, so the cockpit lists it without a
   manual re-detection.
   PVE accepts init on a cluster that already runs Ceph, and replaces its
   networks: refused here, before anything is written.
*/

type Ctx = { params: Promise<{ id: string }> }

/*
   Right after init, PVE still decides "first monitor or not" from the services
   pvestatd last shared across the cluster (every 10 s). On a cluster whose
   Ceph was purged, that list may still hold the old monitors: PVE then answers
   "Could not connect to ceph cluster despite configured monitors" (measured on
   PVE 9.3.1). Up to 15 s of retries let the list catch up; any other error
   stops at once.
*/
const STALE_MONITORS = /despite configured monitors/
const MON_TRIES = 4
const MON_RETRY_MS = 5000

async function createFirstMonitor(conn: unknown, base: string, node: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pveFetch<string>(conn as any, `${base}/mon/${encodeURIComponent(node)}`, { method: 'POST', body: new URLSearchParams() })
    } catch (e: any) {
      if (attempt >= MON_TRIES || !STALE_MONITORS.test(String(e?.message))) throw e
      await new Promise(resolve => setTimeout(resolve, MON_RETRY_MS))
    }
  }
}

/** POST /api/v1/connections/[id]/ceph/init, body { node, network, clusterNetwork?, size, minSize } */
async function handlePost(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params
    const denied = await checkCephWrite(id)
    if (denied) return denied
    const cephDenied = await denyIaasTenantCeph()
    if (cephDenied) return cephDenied

    const parsed = parseInitBody(await req.json().catch(() => ({})))
    if (parsed.ok === false) return NextResponse.json({ error: parsed.error }, { status: 400 })
    const gate = await cephConnection(id)
    if (gate.ok === false) return gate.response
    const { node, fields } = parsed.params
    if (!(await isClusterNode(gate.conn, node))) return NextResponse.json({ error: 'Node not found in this connection' }, { status: 404 })
    if (await isCephDeployed(gate.conn, node)) return CEPH_DEPLOYED()

    const base = `/nodes/${encodeURIComponent(node)}/ceph`
    await pveFetch(gate.conn, `${base}/init`, { method: 'POST', body: new URLSearchParams(fields) })

    const prisma = await getConnectionOwnerPrisma(id, PERMISSIONS.STORAGE_ADMIN)
    await prisma.connection.update({ where: { id }, data: { hasCeph: true } })

    const upid = await createFirstMonitor(gate.conn, base, node)
    return NextResponse.json({ data: { upid, node, hasCeph: true } })
  } catch (e: any) {
    return provisionError('init', e, 'Failed to initialize Ceph')
  }
}

export const POST = withAudit({ category: 'storage', resourceType: 'connection', resourceParam: 'id', action: 'ceph_init' }, handlePost)
