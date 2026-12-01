// src/lib/sdn/writeGuard.ts
// Common gate and error mapping of the provider SDN write routes (#1491).

import { NextResponse } from 'next/server'

import { getConnectionById } from '@/lib/connections/getConnection'
import { PveApplicationError } from '@/lib/proxmox/client'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { sdnOwnVnets } from '@/lib/vdc/sdnReadScope'

import { pveErrorText, SdnInputError, SdnManagedError } from './errors'

type Conn = NonNullable<Awaited<ReturnType<typeof getConnectionById>>>

/**
 * The connection when the caller may change the cluster's SDN, otherwise the
 * response to send. Same rule as the apply: connection.manage, and never a
 * vDC tenant, whose view of the cluster is limited to its own VNets.
 */
export async function sdnWriteGate(connectionId: string): Promise<{ conn: Conn } | { response: Response }> {
  const denied = await checkPermission(PERMISSIONS.CONNECTION_MANAGE, 'connection', connectionId)
  if (denied) return { response: denied }
  const conn = await getConnectionById(connectionId)
  if (!conn) return { response: NextResponse.json({ error: 'Connection not found' }, { status: 404 }) }
  if (await sdnOwnVnets(connectionId)) {
    return { response: NextResponse.json({ error: 'The cluster SDN configuration is managed by the provider' }, { status: 403 }) }
  }
  return { conn }
}

/**
 * 400 for a refused input, 409 for a managed object. A Proxmox answer below
 * 590 is Proxmox refusing the change (it answers 500 for "already defined"
 * or "used by vnet"): 400 with its text, 404 kept. 59x (proxy timeout, node
 * unreachable) and network errors mean Proxmox could not be reached: 502.
 */
export function sdnErrorResponse(e: unknown): Response {
  if (e instanceof SdnInputError) return NextResponse.json({ error: e.message }, { status: 400 })
  if (e instanceof SdnManagedError) return NextResponse.json({ error: e.message }, { status: 409 })
  if (e instanceof PveApplicationError && e.statusCode >= 400 && e.statusCode < 590) {
    return NextResponse.json({ error: pveErrorText(e) }, { status: e.statusCode === 404 ? 404 : 400 })
  }
  return NextResponse.json({ error: pveErrorText(e) }, { status: 502 })
}

/** The JSON body as an object, or an input error. */
export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SdnInputError('Expected a JSON object.')
  return body as Record<string, unknown>
}
