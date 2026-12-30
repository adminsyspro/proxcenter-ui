// src/lib/vdc/quotaHttp.ts
// The HTTP answer of a quota that cannot be verified, shared by every route
// that checks a vDC quota.
import { NextResponse } from 'next/server'

import { QuotaUnverifiableError } from './quotaErrors'

/** 503 with VDC_QUOTA_UNVERIFIABLE for a QuotaUnverifiableError, null for anything else. */
export function quotaUnverifiableResponse(e: unknown): NextResponse | null {
  if (!(e instanceof QuotaUnverifiableError)) return null

  return NextResponse.json({ error: e.message, code: e.code }, { status: 503 })
}
