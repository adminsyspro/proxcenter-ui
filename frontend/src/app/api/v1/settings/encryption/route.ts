// GET /api/v1/settings/encryption: the state of the keys that seal the
// stored secrets (roadmap#311): provider, data keys, values left under each
// key, the processes holding them. No key material, no wrapped value.
// Same bar as the HTTPS settings: a super admin of the provider tenant.

import { NextResponse } from 'next/server'

import { keyringStatus } from '@/lib/crypto/keyring/rotate'
import { requireTlsAdmin } from '@/lib/tls/guard'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const { denied } = await requireTlsAdmin()
  if (denied) return denied
  return NextResponse.json({ data: await keyringStatus() })
}
