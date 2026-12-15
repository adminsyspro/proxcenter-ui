import { NextResponse } from 'next/server'

import { requireInternalCaller } from '@/lib/internal-auth'
import { auditRevokedConsole, checkConsoleGrants, parseConsoleGrant } from '@/lib/console/rightsCheck'

export const runtime = 'nodejs'

/** ws-proxy splits a longer list over several calls. */
const MAX_GRANTS_PER_CALL = 200

// Server-to-server (roadmap#298): ws-proxy sends the grants of the consoles it
// carries, once a minute, and closes the ones refused.
// Gated by APP_SECRET, like the consume routes. A refusal is audited here,
// under the user who opened the console (a pod terminal by its end report).
export async function POST(req: Request) {
  const denied = requireInternalCaller(req)
  if (denied) return denied

  const body = await req.json().catch(() => null)
  const grants = Array.isArray(body?.grants) ? body.grants : null
  if (!grants) return NextResponse.json({ error: 'Missing grants' }, { status: 400 })
  if (grants.length > MAX_GRANTS_PER_CALL) return NextResponse.json({ error: 'Too many grants' }, { status: 413 })

  const verdicts = await checkConsoleGrants(grants)
  const results: Record<string, { verdict: string; cause?: string }> = {}
  for (const [id, v] of verdicts) results[id] = v.cause ? { verdict: v.verdict, cause: v.cause } : { verdict: v.verdict }

  await Promise.all(grants.map(async (raw: unknown) => {
    const grant = parseConsoleGrant(raw)
    const v = grant ? verdicts.get(grant.id) : undefined
    if (!grant || v?.verdict !== 'refused' || !v.cause) return
    await auditRevokedConsole(grant, v.cause).catch((e: any) => {
      console.error('[console-rights] audit of a closed console failed:', e?.message ?? e)
    })
  }))

  return NextResponse.json({ results })
}
