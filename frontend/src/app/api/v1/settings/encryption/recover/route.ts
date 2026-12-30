// POST /api/v1/settings/encryption/recover { recoveryKey }: brings every key
// of the install back under the configured key-encrypting key with the
// recovery key, after the previous key-encrypting key was lost (roadmap#311).

import { NextResponse } from 'next/server'

import { consumeRateLimit } from '@/lib/api-tokens/rateLimit'
import { withAudit } from '@/lib/audit/withAudit'
import { InvalidRecoveryKeyError, recoverWithKey } from '@/lib/crypto/keyring/recovery'
import type { Actor } from '@/lib/crypto/keyring/rotate'
import { keyringUnavailable, requestRefresh } from '@/lib/crypto/keyring/state'
import { clientIpFromHeaders } from '@/lib/net/clientIp'
import { vipRedirectApplies } from '@/lib/ha/vipRedirect'
import { requireTlsAdmin } from '@/lib/tls/guard'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Tries per minute without a session: from one address, and in all. */
const PER_ADDRESS = 10
const IN_ALL = 60

async function handlePost(req: Request) {
  const guard = await requireTlsAdmin()
  let actor: Actor
  if (!guard.denied) actor = { userId: guard.userId, userEmail: guard.userEmail }
  else if (keyringUnavailable()) {
    // The keys are lost: signing in may itself need sealed secrets (a TOTP
    // seed, an LDAP bind password, an OIDC client secret). The recovery key,
    // 96 random bytes, is then the credential; the tries are limited, and it
    // only moves the keys under the key-encrypting key already configured.
    // As the audit resolves it (trusted reverse proxies policy).
    const ip = (await clientIpFromHeaders(req.headers)) ?? 'unknown'
    if (!consumeRateLimit(`key-recovery:${ip}`, PER_ADDRESS).allowed || !consumeRateLimit('key-recovery', IN_ALL).allowed) {
      return NextResponse.json({ error: 'too_many_attempts' }, { status: 429, headers: { 'Retry-After': '60' } })
    }
    actor = { ip }
  } else return guard.denied
  const body = await req.json().catch(() => null) as { recoveryKey?: unknown } | null
  if (typeof body?.recoveryKey !== 'string' || !body.recoveryKey.trim()) return NextResponse.json({ error: 'invalid_recovery_key' }, { status: 400 })
  try {
    const { moved, kekReset } = await recoverWithKey(body.recoveryKey, actor)
    // This process serves again at once; the others pick the keys up at
    // their next refresh. A failed reload is retried by that refresh too.
    await requestRefresh().catch((err: Error) => console.error('[keyring] reload after recovery failed:', err.message))
    // On a node address of an HA install, ProxCenter opens on the VIP, which
    // comes back with the orchestrators: the page waits for it.
    const opensOnVip = vipRedirectApplies(req.headers.get('host') || new URL(req.url).host)
    return NextResponse.json({ data: { moved, available: !keyringUnavailable(), opensOnVip, kekReset } })
  } catch (err) {
    if (err instanceof InvalidRecoveryKeyError) return NextResponse.json({ error: 'invalid_recovery_key' }, { status: 400 })
    // The card points to the server log: the cause goes there (key ids and
    // provider names, never key material).
    console.error('[encryption] the keys could not be recovered:', err instanceof Error ? err.message : err)
    throw err
  }
}

// recoverWithKey writes the audit row itself; withAudit covers a failure.
export const POST = withAudit({ category: 'security', action: 'encryption.recovery_key', resourceType: 'encryption_key' }, handlePost)
