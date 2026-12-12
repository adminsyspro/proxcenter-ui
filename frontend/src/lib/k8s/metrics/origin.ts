/**
 * Whether two addresses share scheme, host and port: the stored token of an
 * external Prometheus is only ever sent back to the origin it was given for.
 */
export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

interface TlsTarget {
  externalUrl?: string | null
  caDataPem?: string | null
  insecureSkipTlsVerify?: boolean | null
}

/**
 * Whether the stored token may go with what is typed: same origin, same
 * certificate authority, and certificate checks not newly turned off. A
 * weaker TLS setting would let whoever answers for that host read the token.
 */
export function tokenReusable(stored: TlsTarget | null | undefined, typed: TlsTarget): boolean {
  if (!stored) return false
  return sameOrigin(stored.externalUrl, typed.externalUrl)
    && (stored.caDataPem ?? '').trim() === (typed.caDataPem ?? '').trim()
    && (!typed.insecureSkipTlsVerify || !!stored.insecureSkipTlsVerify)
}
