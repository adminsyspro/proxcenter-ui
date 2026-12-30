/**
 * A saved secret goes only to the server it was typed for. Every settings form
 * keeps its secret when the field is left blank: that holds while the address
 * is the same, and the secret is asked for again when it is not.
 */

export const SECRET_RETYPE_CODE = "secret_retype_required"
export const SSH_SECRET_RETYPE_CODE = "ssh_secret_retype_required"

const MESSAGES = {
  [SECRET_RETYPE_CODE]:
    "The server address or its certificate checks changed: type the password or key again, the saved one is only sent to the server it was saved for",
  [SSH_SECRET_RETYPE_CODE]:
    "The server address changed: type the SSH password again, the saved one is only sent to the server it was saved for",
}

type RetypeCode = keyof typeof MESSAGES

/** The body of the 400 a route answers. */
export function secretRetypeBody(code: RetypeCode = SECRET_RETYPE_CODE): { code: RetypeCode; error: string } {
  return { code, error: MESSAGES[code] }
}

/** Thrown where the saved secret is resolved, answered by the route with `secretRetypeBody()`. */
export class SecretRetypeRequired extends Error {
  readonly code = SECRET_RETYPE_CODE
  constructor() {
    super(MESSAGES[SECRET_RETYPE_CODE])
  }
}

type Address = string | null | undefined

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443", "ldap:": "389", "ldaps:": "636" }

function serverOf(address: Address): string | null {
  if (!address) return null
  try {
    const url = new URL(address.trim())
    if (!url.hostname) return null
    return `${url.protocol}//${url.hostname.toLowerCase()}:${url.port || DEFAULT_PORTS[url.protocol] || ""}`
  } catch {
    return null
  }
}

/** Same scheme, host and port. An address that cannot be read is the same as none. */
export function sameServer(a: Address, b: Address): boolean {
  const server = serverOf(a)
  return server !== null && server === serverOf(b)
}

/**
 * What a save without a typed secret does with the stored one: kept while every
 * address is on a server it was saved for, dropped when no address is left,
 * else asked for again.
 */
export function savedSecretUse(saved: Address[], next: Address[]): "keep" | "drop" | "retype" {
  const used = next.filter(Boolean)
  if (used.length === 0) return "drop"
  return used.every(address => saved.some(s => sameServer(s, address))) ? "keep" : "retype"
}

interface TlsServer {
  url: Address
  tlsInsecure?: boolean | null
  caCert?: string | null
}

/** The same server, trusted no less: same authority, certificate checks not newly turned off. */
export function sameTlsServer(saved: TlsServer, next: TlsServer): boolean {
  return sameServer(saved.url, next.url)
    && (saved.caCert ?? "").trim() === (next.caCert ?? "").trim()
    && (!next.tlsInsecure || !!saved.tlsInsecure)
}
