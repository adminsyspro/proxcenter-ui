import { NextResponse } from 'next/server'
import { requireInternalCaller } from '@/lib/internal-auth'
import { authorizeRelayCall } from '@/lib/k8s/relay/authorize'

export const runtime = 'nodejs'

const NO_STORE = { 'Cache-Control': 'no-store' }

// Server-to-server: start.js (k8s-relay.mts) trades a kubectl relay token for
// the signed identity the orchestrator acts under. Gated by APP_SECRET, like
// the other internal routes; the answer is always 200, the verdict in it.
export async function POST(req: Request) {
  const denied = requireInternalCaller(req)
  if (denied) return denied
  const body = (await req.json().catch(() => null)) as { token?: unknown; clusterId?: unknown; clientIp?: unknown } | null
  if (typeof body?.token !== 'string' || typeof body.clusterId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.clusterId)) {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  }
  try {
    const r = await authorizeRelayCall({ token: body.token, clusterId: body.clusterId, clientIp: typeof body.clientIp === 'string' ? body.clientIp : '' })
    return NextResponse.json(r, { headers: NO_STORE })
  } catch (e) {
    console.error('[k8s-relay] authorize failed:', e instanceof Error ? e.message : 'unknown error')
    return NextResponse.json({ ok: false, status: 502, reason: 'BadGateway', message: 'ProxCenter could not check the kubectl token, try again' }, { headers: NO_STORE })
  }
}
