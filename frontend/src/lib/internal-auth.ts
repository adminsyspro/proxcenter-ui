import { NextResponse } from "next/server"

import { constantTimeStringEqual } from "@/lib/crypto/constantTime"

// Server-side caller authentication for /api/internal/* routes. These
// routes are listed in publicApiRoutes in proxy.ts because they
// have to be reachable by the ws-proxy process without a NextAuth
// session, but that makes them reachable by anyone who can hit the
// Next.js port. A plain x-internal-caller string header is trivially
// spoofable: clients can attach any header value. The shared secret
// below closes that gap, and the constant-time compare avoids leaking
// which character mismatched.
//
// The secret is drawn at each start by start.js (globalThis.__pxcInternalSecret)
// and never written anywhere: ws-proxy, the kubectl relay and Next run in
// that one process and call each other on localhost (roadmap#311). Outside
// production, where ws-proxy may run as its own process, APP_SECRET stands
// in. Any caller without the secret gets 403 with no further information.

declare global {
  // eslint-disable-next-line no-var
  var __pxcInternalSecret: string | undefined
}

const EXPECTED_CALLER = "proxcenter-ws-proxy"

/** The secret internal callers must present; "" when none is set. */
export function internalSecret(): string {
  if (globalThis.__pxcInternalSecret) return globalThis.__pxcInternalSecret
  return process.env.NODE_ENV === "production" ? "" : process.env.APP_SECRET || ""
}

export function requireInternalCaller(req: Request): NextResponse | null {
  const caller = req.headers.get("x-internal-caller") || ""
  if (caller !== EXPECTED_CALLER) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  const expected = internalSecret()
  if (!expected) {
    return NextResponse.json({ error: "Server misconfigured: no internal secret" }, { status: 500 })
  }
  const provided = req.headers.get("x-internal-secret") || ""
  if (!constantTimeStringEqual(provided, expected)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  return null
}
