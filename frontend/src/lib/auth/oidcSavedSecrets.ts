import { sameServer, savedSecretUse } from "@/lib/crypto/savedSecret"

/** What a save reads of the stored connection to decide on its secrets. */
export const OIDC_SAVED_SECRETS_SELECT = {
  issuerUrl: true,
  tokenUrl: true,
  clientSecretEnc: true,
  proxyUrl: true,
  proxyPasswordEnc: true,
} as const

interface OidcAddresses {
  issuerUrl?: string | null
  tokenUrl?: string | null
  proxyUrl?: string | null
}

/**
 * The secrets of an OIDC connection saved with a blank field. The client secret
 * goes to the token endpoint, typed or read from the issuer's document, and the
 * proxy password to the proxy. Returns the columns to clear, or "retype" when a
 * secret would go to a server it was not saved for.
 */
export function keptOidcSecrets(
  saved: (OidcAddresses & { clientSecretEnc: string | null; proxyPasswordEnc: string | null }) | null,
  next: OidcAddresses & { proxyUsername?: string | null; clientSecretTyped: boolean; proxyPasswordTyped: boolean },
): "retype" | { clientSecretEnc?: null } {
  if (!saved) return {}
  const usesProxyPassword = !!next.proxyUrl && !!next.proxyUsername && !next.proxyPasswordTyped
  if (saved.proxyPasswordEnc && usesProxyPassword && !sameServer(saved.proxyUrl, next.proxyUrl)) return "retype"
  if (!saved.clientSecretEnc || next.clientSecretTyped) return {}

  const use = savedSecretUse([saved.issuerUrl, saved.tokenUrl], [next.issuerUrl, next.tokenUrl])
  if (use === "retype") return "retype"
  return use === "drop" ? { clientSecretEnc: null } : {}
}
