// The start of a rolling-update relay request, shared by the launch and the
// preflight routes: the caller's right, the connection, and the refusal of
// free-form commands (roadmap#107) before any credential is read.

import { NextResponse } from 'next/server'

import { checkPermission, PERMISSIONS } from '@/lib/rbac'

import { asksForFreeCommands, FREE_COMMANDS_REFUSED } from './freeCommands'

export type RollingRelayRequest = { response: Response } | { body: any; connectionId: string }

export async function readRollingRelayRequest(req: Request): Promise<RollingRelayRequest> {
  const denied = await checkPermission(PERMISSIONS.AUTOMATION_EXECUTE)
  if (denied) return { response: denied }

  const body = await req.json()
  const connectionId = body?.connection_id

  if (!connectionId) {
    return { response: NextResponse.json({ error: 'connection_id is required' }, { status: 400 }) }
  }
  if (asksForFreeCommands(body?.config)) {
    return { response: NextResponse.json({ error: FREE_COMMANDS_REFUSED }, { status: 400 }) }
  }

  return { body, connectionId }
}
