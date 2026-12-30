import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ provider: vi.fn(), infra: vi.fn(), check: vi.fn() }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: () => m.provider() }))
vi.mock('@/lib/k8s/server/providerInfra', async (orig) => ({
  ...(await orig<typeof import('@/lib/k8s/server/providerInfra')>()),
  providerInfraBlock: () => m.infra(),
}))

import { tenantInfraGuard } from '@/lib/k8s/server/tenantGuard'
import { registryAgent } from './http'

const block = (ip: string) => ip.startsWith('172.18.')

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.infra.mockResolvedValue(block)
})

describe('the guard a tenant\'s outbound requests carry', () => {
  it('refuses the provider\'s infrastructure for a tenant, nothing more for the provider', async () => {
    m.provider.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await tenantInfraGuard()).toEqual({ blockAlso: block })
    m.provider.mockResolvedValue(null)
    expect(await tenantInfraGuard()).toEqual({})
    // No session to tell: the stricter answer.
    m.provider.mockRejectedValue(new Error('no request'))
    expect(await tenantInfraGuard()).toEqual({ blockAlso: block })
  })

  it('a registry agent refuses what the guard adds before dialing', async () => {
    const agent = registryAgent({ blockAlso: block }) as any
    const err = await new Promise<unknown>(resolve => agent.createConnection({ host: '172.18.0.3', port: 8080 }, (e: unknown) => resolve(e)))
    expect((err as Error).message).toMatch(/SSRF guard/)
  })
})
