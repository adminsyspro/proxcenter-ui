import { providerInfraBlock } from './providerInfra'

/**
 * What a request made on a tenant's behalf (a backup target, a registry)
 * refuses on top of the SSRF policy: the provider's infrastructure for a
 * tenant, nothing more for the provider. Without a session to tell, the
 * stricter answer.
 */
export async function tenantInfraGuard(): Promise<{ blockAlso?: (ip: string) => boolean }> {
  const { requireProviderTenant } = await import('@/lib/tenant')
  const provider = await requireProviderTenant().then(r => r === null).catch(() => false)
  return provider ? {} : { blockAlso: await providerInfraBlock() }
}
