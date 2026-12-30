// What the rolling-update launch and preflight routes share: the caller's
// right, the connection, the refusal of free-form commands (roadmap#107)
// before any credential is read, then the SSH access sent to the orchestrator.

import { NextResponse } from 'next/server'

import { getConnectionOwnerPrisma } from '@/lib/connections/ownerPrisma'
import { ROLLING_UPDATE } from '@/lib/orchestrator/bodyShapes'
import { readKnownFields } from '@/lib/orchestrator/requestBody'
import { loadOrchestratorSshAccess, type OrchestratorSshAccess } from '@/lib/orchestrator/sshCredentials'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'

import { asksForFreeCommands, FREE_COMMANDS_REFUSED } from './freeCommands'

export type RollingRelayRequest = { response: Response } | { body: any; connectionId: string }

export async function readRollingRelayRequest(req: Request): Promise<RollingRelayRequest> {
  const denied = await checkPermission(PERMISSIONS.AUTOMATION_EXECUTE)
  if (denied) return { response: denied }

  const raw = await req.json()
  const connectionId = raw?.connection_id

  if (!connectionId) {
    return { response: NextResponse.json({ error: 'connection_id is required' }, { status: 400 }) }
  }
  // Held somewhere is not enough: the update reboots the nodes of this cluster.
  const deniedHere = await checkPermission(PERMISSIONS.AUTOMATION_EXECUTE, 'connection', String(connectionId))
  if (deniedHere) return { response: deniedHere }
  if (asksForFreeCommands(raw?.config)) {
    return { response: NextResponse.json({ error: FREE_COMMANDS_REFUSED }, { status: 400 }) }
  }

  // Only the fields of the contract travel: the SSH access of the nodes is added by the route.
  const read = readKnownFields(raw, ROLLING_UPDATE)
  if ('response' in read) return read

  return { body: read.body, connectionId }
}

/**
 * The connection's SSH credentials and per-node overrides for the
 * orchestrator, or the answer to give: 404 for an unknown connection, 500
 * when a stored key cannot be decrypted (an update must not start half-armed).
 * On a connection an MSP tenant owns, the provider user needs the right on
 * that connection: readRollingRelayRequest checks it without naming one.
 */
export async function loadRelaySshAccess(connectionId: string): Promise<{ response: Response } | { access: OrchestratorSshAccess }> {
  let access: OrchestratorSshAccess | null

  try {
    access = await loadOrchestratorSshAccess(await getConnectionOwnerPrisma(connectionId, PERMISSIONS.AUTOMATION_EXECUTE), connectionId)
  } catch (e) {
    console.error('Failed to decrypt SSH key:', (e as Error)?.message)

    return { response: NextResponse.json({ error: 'Failed to decrypt SSH credentials' }, { status: 500 }) }
  }

  return access ? { access } : { response: NextResponse.json({ error: 'Connection not found' }, { status: 404 }) }
}
