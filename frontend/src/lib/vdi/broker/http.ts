/**
 * Answers of the /broker/v1 routes (roadmap#285): `{ data }` or a bare error
 * code, never a name outside the caller's tenant.
 */
import { NextResponse } from 'next/server'
import type { z } from 'zod'

export function brokerError(error: string, status: number, headers?: Record<string, string>): Response {
  return NextResponse.json({ error }, { status, headers })
}

/** The portal has no password for this domain account: it asks the user for it. */
export function windowsPasswordRequired(account: { username: string; domain: string }): Response {
  return NextResponse.json({ error: 'windows_password_required', account }, { status: 409 })
}

export function brokerData(data: unknown, headers?: Record<string, string>): Response {
  return NextResponse.json({ data }, { headers })
}

/** The JSON body parsed by `schema`; null when it is not JSON or does not match. */
export async function readBody<S extends z.ZodType>(req: Request, schema: S): Promise<z.output<S> | null> {
  const raw: unknown = await req.json().catch(() => undefined)
  const parsed = schema.safeParse(raw)
  return parsed.success ? parsed.data : null
}
