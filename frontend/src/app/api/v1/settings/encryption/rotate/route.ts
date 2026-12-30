// POST /api/v1/settings/encryption/rotate: starts a rotation of the data key
// (roadmap#311). The new key becomes active once every running process holds
// it, the stored secrets then move to it in the background, and the old key
// retires once nothing is left under it. Audited.

import { NextResponse } from 'next/server'

import { withAudit } from '@/lib/audit/withAudit'
import { RotationInProgressError, rotateDek } from '@/lib/crypto/keyring/rotate'
import { requireTlsAdmin } from '@/lib/tls/guard'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function handlePost() {
  const guard = await requireTlsAdmin()
  if (guard.denied) return guard.denied
  try {
    const { kid } = await rotateDek({ userId: guard.userId, userEmail: guard.userEmail })
    return NextResponse.json({ data: { kid } }, { status: 202 })
  } catch (err) {
    if (err instanceof RotationInProgressError) return NextResponse.json({ error: 'rotation_in_progress' }, { status: 409 })
    // The card points to the server log: the cause goes there (key ids and
    // provider names, never key material).
    console.error('[encryption] the data key could not rotate:', err instanceof Error ? err.message : err)
    throw err
  }
}

// rotateDek writes the audit row itself (key id); withAudit covers a failure.
export const POST = withAudit({ category: 'security', action: 'encryption.rotate_dek', resourceType: 'encryption_key' }, handlePost)
