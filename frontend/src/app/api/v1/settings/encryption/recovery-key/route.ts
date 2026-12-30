// POST /api/v1/settings/encryption/recovery-key { replace? }: creates the
// recovery key that escrows every key of the install (roadmap#311), or
// replaces the existing one, which then opens nothing. The answer is the only
// place it ever appears: the server keeps its public half only.

import { NextResponse } from 'next/server'

import { withAudit } from '@/lib/audit/withAudit'
import { createRecoveryKey, RecoveryKeyExistsError } from '@/lib/crypto/keyring/recovery'
import { requireTlsAdmin } from '@/lib/tls/guard'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function handlePost(req: Request) {
  const guard = await requireTlsAdmin()
  if (guard.denied) return guard.denied
  const body = await req.json().catch(() => null) as { replace?: unknown } | null
  try {
    const recoveryKey = await createRecoveryKey({ userId: guard.userId, userEmail: guard.userEmail }, { replace: body?.replace === true })
    return NextResponse.json({ data: { recoveryKey } }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof RecoveryKeyExistsError) return NextResponse.json({ error: 'recovery_key_exists' }, { status: 409 })
    // The card points to the server log: the cause goes there (key ids and
    // provider names, never key material).
    console.error('[encryption] the recovery key could not be created:', err instanceof Error ? err.message : err)
    throw err
  }
}

// createRecoveryKey writes the audit row itself; withAudit covers a failure.
export const POST = withAudit({ category: 'security', action: 'encryption.recovery_key', resourceType: 'encryption_key' }, handlePost)
