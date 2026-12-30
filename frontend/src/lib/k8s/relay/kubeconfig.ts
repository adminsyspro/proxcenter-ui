// The kubeconfig of the kubectl relay: ProxCenter's own address as the API
// server, the relay token as the credential. kubectl sends a token over
// HTTPS only, so ProxCenter's public address (APP_URL) must be https; the
// certificate ProxCenter serves itself is added as the authority when it is
// self-signed (one issued by an ACME or a company CA is trusted as it is).

import { prisma } from '@/lib/db/prisma'
import { loadTlsSettings } from '@/lib/tls/settings'
import { buildKubeconfigYaml } from '../server/client'

export const RELAY_PATH = '/k8s-relay/'

/** ProxCenter's public https origin, or null when APP_URL is missing or plain http. */
export function relayOrigin(appUrl = process.env.APP_URL): string | null {
  if (!appUrl) return null
  try {
    const u = new URL(appUrl)
    return u.protocol === 'https:' ? u.origin : null
  } catch {
    return null
  }
}

/**
 * The certificate ProxCenter serves, when it serves HTTPS itself with a
 * self-signed one: kubectl must be told to trust it. Behind a reverse proxy
 * (built-in HTTPS off), the proxy's certificate is the one kubectl sees.
 */
async function selfSignedCa(): Promise<string | undefined> {
  const settings = await loadTlsSettings().catch(() => null)
  if (!settings?.enabled) return undefined
  const tls = await prisma.tlsCertificate.findFirst({ where: { isActive: true }, select: { source: true, certPem: true } }).catch(() => null)
  return tls?.source === 'self_signed' ? tls.certPem : undefined
}

export async function buildRelayKubeconfig(input: { origin: string; clusterId: string; clusterName: string; token: string }): Promise<string> {
  return buildKubeconfigYaml({
    apiServerUrl: `${input.origin}${RELAY_PATH}${input.clusterId}`,
    caDataPem: await selfSignedCa(),
    credentialType: 'token',
    credential: input.token,
    contextName: `proxcenter-${input.clusterName}`,
  } as Parameters<typeof buildKubeconfigYaml>[0])
}
