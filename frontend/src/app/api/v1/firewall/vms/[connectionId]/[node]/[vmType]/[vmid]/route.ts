export const dynamic = "force-dynamic"
// src/app/api/v1/firewall/vms/[connectionId]/[node]/[vmType]/[vmid]/route.ts
import { NextRequest, NextResponse } from 'next/server'

import { getOrchestratorClient } from '@/lib/orchestrator/client'
import { orchestratorPath } from '@/lib/orchestrator/path'
import { refuseAmbiguousBody } from '@/lib/orchestrator/requestBody'
import { verifyConnectionOwnership } from '@/lib/tenant'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { getConnectionById } from '@/lib/connections/getConnection'
import { orchestratorOrPve } from '@/lib/firewall/withPveFallback'
import { firewallResourceType, invalidResourceType } from '@/lib/firewall/pathParams'
import * as pveDirect from '@/lib/firewall/pveDirect'
import { guardSessionGuest } from '@/lib/vdc/guestGuard'
import { withAudit } from '@/lib/audit/withAudit'
import { forgetGuestCoverage } from '@/lib/firewall/guestCoverage'
import { forgetGroupUsage } from '@/lib/firewall/groupUsage'

type RouteContext = {
  params: Promise<{ connectionId: string; node: string; vmType: string; vmid: string }>
}

// GET - Récupère options ou règles firewall d'une VM/CT
// ?type=options ou ?type=rules
async function getHandler(req: NextRequest, ctx: RouteContext) {
  try {
    const { connectionId, node, vmType, vmid } = await ctx.params
    const ownershipDenied = await verifyConnectionOwnership(connectionId)
    if (ownershipDenied) return ownershipDenied

    const denied = await checkPermission(PERMISSIONS.NODE_VIEW, "connection", connectionId)
    if (denied) return denied

    // node.view is connection-wide: the guest itself must be inside the vDC.
    const scopeDenied = await guardSessionGuest({ connectionId, conn: () => getConnectionById(connectionId), type: vmType, node, vmid })
    if (scopeDenied) return scopeDenied

    const url = new URL(req.url)
    const type = firewallResourceType(url.searchParams.get('type'))
    if (!type) return invalidResourceType()

    const orchestrator = getOrchestratorClient()
    const endpoint = orchestratorPath`/firewall/vms/${connectionId}/${node}/${vmType}/${vmid}/${type}`

    const result = await orchestratorOrPve(
      'firewall/vms',
      () => orchestrator.get(endpoint),
      async () => {
        const conn = await getConnectionById(connectionId)

        return type === 'rules'
          ? pveDirect.getVMRules(conn, node, vmType, vmid)
          : pveDirect.getVMOptions(conn, node, vmType, vmid)
      },
    )

    return NextResponse.json(result)
  } catch (e: any) {
    console.error("[firewall/vms] GET error:", e)
    
return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

// POST - Ajoute une règle firewall
async function postHandler(req: NextRequest, ctx: RouteContext) {
  try {
    const { connectionId, node, vmType, vmid } = await ctx.params
    const ownershipDenied = await verifyConnectionOwnership(connectionId)
    if (ownershipDenied) return ownershipDenied

    const denied = await checkPermission(PERMISSIONS.NODE_MANAGE, "connection", connectionId)
    if (denied) return denied

    const scopeDenied = await guardSessionGuest({ connectionId, conn: () => getConnectionById(connectionId), type: vmType, node, vmid })
    if (scopeDenied) return scopeDenied

    const body = await req.json()
    const ambiguous = refuseAmbiguousBody(body)
    if (ambiguous) return ambiguous

    const orchestrator = getOrchestratorClient()

    const result = await orchestratorOrPve(
      'firewall/vms',
      () => orchestrator.post(orchestratorPath`/firewall/vms/${connectionId}/${node}/${vmType}/${vmid}/rules`, body),
      async () => pveDirect.addVMRule(await getConnectionById(connectionId), node, vmType, vmid, body),
    )
    // The security group usage read this guest's rules as they were: it reads them again, alone.
    forgetGroupUsage(connectionId, { type: vmType, vmid })

    return NextResponse.json(result, { status: 201 })
  } catch (e: any) {
    console.error("[firewall/vms] POST error:", e)
    
return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

// PUT - Met à jour les options firewall
async function putHandler(req: NextRequest, ctx: RouteContext) {
  try {
    const { connectionId, node, vmType, vmid } = await ctx.params
    const ownershipDenied = await verifyConnectionOwnership(connectionId)
    if (ownershipDenied) return ownershipDenied

    const denied = await checkPermission(PERMISSIONS.NODE_MANAGE, "connection", connectionId)
    if (denied) return denied

    const scopeDenied = await guardSessionGuest({ connectionId, conn: () => getConnectionById(connectionId), type: vmType, node, vmid })
    if (scopeDenied) return scopeDenied

    const body = await req.json()
    const ambiguous = refuseAmbiguousBody(body)
    if (ambiguous) return ambiguous

    const orchestrator = getOrchestratorClient()

    const result = await orchestratorOrPve(
      'firewall/vms',
      () => orchestrator.put(orchestratorPath`/firewall/vms/${connectionId}/${node}/${vmType}/${vmid}/options`, body),
      async () => pveDirect.updateVMOptions(await getConnectionById(connectionId), node, vmType, vmid, body),
    )
    // The coverage read this guest's options as they were: it reads them again, alone (UA44).
    forgetGuestCoverage(connectionId, { type: vmType, vmid })

    return NextResponse.json(result)
  } catch (e: any) {
    console.error("[firewall/vms] PUT error:", e)
    
return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const GET = withPublicApiGuard("fw-vm-get", getHandler)
export const POST = withAudit({ category: 'firewall', resourceType: 'guest', resourceParam: 'vmid', resourceTypeParam: 'vmType' }, withPublicApiGuard("fw-vm-rule-create", postHandler))
export const PUT = withAudit({ category: 'firewall', resourceType: 'guest', resourceParam: 'vmid', resourceTypeParam: 'vmType' }, withPublicApiGuard("fw-vm-options-update", putHandler))
