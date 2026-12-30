import { NextResponse } from 'next/server'
import { requireInternalCaller } from '@/lib/internal-auth'
import { takeExecConnection } from '@/lib/k8s/podAccess/sessions'

export const runtime = 'nodejs'

// Server-to-server: ws-proxy trades the browser's single-use session id for
// the parameters of the pod's exec stream (pinned address, TLS, credential).
// Gated by APP_SECRET, like the other consume routes.
export async function POST(req: Request) {
  const denied = requireInternalCaller(req)
  if (denied) return denied
  const { sessionId } = await req.json().catch(() => ({}))
  if (typeof sessionId !== 'string' || !sessionId) return NextResponse.json({ error: 'Missing sessionId' }, { status: 400 })
  const conn = takeExecConnection(sessionId)
  if (!conn) return NextResponse.json({ error: 'Session not found/expired' }, { status: 404 })
  return NextResponse.json(conn)
}
