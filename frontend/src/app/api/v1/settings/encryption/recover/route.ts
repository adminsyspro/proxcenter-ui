// POST /api/v1/settings/encryption/recover { recoveryKey }: brings every key
// of the install back under the configured key-encrypting key with the
// recovery key, after the previous key-encrypting key was lost (roadmap#311).

import { NextResponse } from 'next/server'

import { withAudit } from '@/lib/audit/withAudit'
import { InvalidRecoveryKeyError, recoverWithKey } from '@/lib/crypto/keyring/recovery'
import { requireTlsAdmin } from '@/lib/tls/guard'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function handlePost(req: Request) {
  const guard = await requireTlsAdmin()
  if (guard.denied) return guard.denied
  const body = await req.json().catch(() => null) as { recoveryKey?: unknown } | null
  if (typeof body?.recoveryKey !== 'string' || !body.recoveryKey.trim()) return NextResponse.json({ error: 'invalid_recovery_key' }, { status: 400 })
  try {
    const moved = await recoverWithKey(body.recoveryKey, { userId: guard.userId, userEmail: guard.userEmail })
    return NextResponse.json({ data: { moved } })
  } catch (err) {
    if (err instanceof InvalidRecoveryKeyError) return NextResponse.json({ error: 'invalid_recovery_key' }, { status: 400 })
    throw err
  }
}

// recoverWithKey writes the audit row itself; withAudit covers a failure.
export const POST = withAudit({ category: 'security', action: 'encryption.recovery_key', resourceType: 'encryption_key' }, handlePost)
