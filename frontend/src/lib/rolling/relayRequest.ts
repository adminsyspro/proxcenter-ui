// What the rolling-update launch and preflight routes share: the caller's
// right, the connection, the refusal of free-form commands (roadmap#107)
// before any credential is read, then the SSH access sent to the orchestrator.

import { NextResponse } from 'next/server'

import { loadOrchestratorSshAccess, type OrchestratorSshAccess } from '@/lib/orchestrator/sshCredentials'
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

type PrismaLike = Parameters<typeof loadOrchestratorSshAccess>[0]

/**
 * The connection's SSH credentials and per-node overrides for the
 * orchestrator, or the answer to give: 404 for an unknown connection, 500
 * when a stored key cannot be decrypted (an update must not start half-armed).
 */
export async function loadRelaySshAccess(prisma: PrismaLike, connectionId: string): Promise<{ response: Response } | { access: OrchestratorSshAccess }> {
  let access: OrchestratorSshAccess | null

  try {
    access = await loadOrchestratorSshAccess(prisma, connectionId)
  } catch (e) {
    console.error('Failed to decrypt SSH key:', (e as Error)?.message)

    return { response: NextResponse.json({ error: 'Failed to decrypt SSH credentials' }, { status: 500 }) }
  }

  return access ? { access } : { response: NextResponse.json({ error: 'Connection not found' }, { status: 404 }) }
}
