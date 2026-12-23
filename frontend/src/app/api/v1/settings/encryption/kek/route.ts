// PUT /api/v1/settings/encryption/kek { kind, settings }: sets the
// key-encrypting key from the settings card (roadmap#311): a KMS (vault, ovh,
// scaleway) and its credential, or 'config' to go back to the installation's
// configuration (kek.env, APP_SECRET by default). A round trip proves the new
// key first; the keys then move to it once every running process can use it.
// The credential never comes back in an answer. Audited.
// An external KMS is Enterprise (key_management): another KMS than the one in
// place needs the licence; going back to the configuration, or a new
// credential for the KMS in place, never does (a lapsed licence never strands
// the keys).

import { NextResponse } from 'next/server'

import { withAudit } from '@/lib/audit/withAudit'
import { requireFeature } from '@/lib/auth/requireEnterprise'
import { KekSettingsError, storedKek } from '@/lib/crypto/keyring/kekSettings'
import {
  KekChangeInProgressError, KekTestFailedError, RecoveryKeyRequiredError, loadStoredKek, setKekFromCard,
} from '@/lib/crypto/keyring/kekSettingsStore'
import { requestRefresh } from '@/lib/crypto/keyring/state'
import { Features } from '@/lib/license/features'
import { requireTlsAdmin } from '@/lib/tls/guard'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KINDS = new Set(['vault', 'ovh', 'scaleway', 'config'])

type Kind = 'vault' | 'ovh' | 'scaleway' | 'config'
type KekBody = { kind: Kind; settings?: Record<string, unknown> }

/** The body as a setting, or null: a known kind and, when present, settings as an object. */
function readBody(body: { kind?: unknown; settings?: unknown } | null): KekBody | null {
  if (typeof body?.kind !== 'string' || !KINDS.has(body.kind)) return null
  const settings = body.settings
  if (settings !== undefined && (typeof settings !== 'object' || settings === null || Array.isArray(settings))) return null
  return { kind: body.kind as Kind, settings: settings as Record<string, unknown> | undefined }
}

/** Another KMS than the one in place needs key_management; the 403 when it is missing. */
async function licenceDenied(kind: Kind): Promise<Response | null> {
  if (kind === 'config') return null
  await loadStoredKek()
  if (storedKek()?.current?.PROXCENTER_KEK_PROVIDER === kind) return null
  return requireFeature(Features.KEY_MANAGEMENT)
}

/** The answer for a refusal the store explains, or null for an unexpected failure. */
function refusal(err: unknown): Response | null {
  if (err instanceof KekSettingsError) return NextResponse.json({ error: 'invalid_settings', detail: err.message }, { status: 400 })
  if (err instanceof KekTestFailedError) return NextResponse.json({ error: 'kek_test_failed', detail: err.message }, { status: 400 })
  if (err instanceof RecoveryKeyRequiredError) return NextResponse.json({ error: 'recovery_key_required' }, { status: 409 })
  if (err instanceof KekChangeInProgressError) return NextResponse.json({ error: 'kek_change_in_progress' }, { status: 409 })
  return null
}

async function handlePut(req: Request) {
  const guard = await requireTlsAdmin()
  if (guard.denied) return guard.denied
  const body = readBody(await req.json().catch(() => null))
  if (!body) return NextResponse.json({ error: 'invalid_settings' }, { status: 400 })
  const unlicensed = await licenceDenied(body.kind)
  if (unlicensed) return unlicensed
  try {
    const result = await setKekFromCard(body, { userId: guard.userId, userEmail: guard.userEmail })
    // This process says at once that it can use the new key-encrypting key.
    await requestRefresh()
    return NextResponse.json({ data: result })
  } catch (err) {
    const answer = refusal(err)
    if (answer) return answer
    console.error('[encryption] the key-encrypting key could not be set:', err instanceof Error ? err.message : err)
    throw err
  }
}

// setKekFromCard writes the audit row itself (from, to); withAudit covers a failure.
// The body is a KMS login (a Vault role_id with its secret_id): never in the audit.
export const PUT = withAudit({ category: 'security', action: 'encryption.set_kek', resourceType: 'encryption_key', omitRequestBody: true }, handlePut)
