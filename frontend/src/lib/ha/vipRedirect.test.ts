// The node-address-to-VIP redirect decision, shared by the proxy and the key
// recovery route (roadmap#311). The proxy tests cover the redirect itself.
import { beforeEach, describe, expect, it, vi } from 'vitest'

async function load(env: Record<string, string>) {
  vi.resetModules()
  vi.unstubAllEnvs()
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  return import('./vipRedirect')
}

const HA = { HA_ENABLED: 'true', VIP: '10.0.0.100' }

beforeEach(() => {
  vi.unstubAllEnvs()
})

describe('VIP redirect decision', () => {
  it('applies to a node address of an HA install', async () => {
    const { vipRedirectApplies } = await load(HA)
    expect(vipRedirectApplies('10.0.0.41:443')).toBe(true)
  })

  it.each([
    ['the VIP itself', HA, '10.0.0.100'],
    ['localhost', HA, 'localhost:3000'],
    ['the NEXTAUTH_URL host', { ...HA, NEXTAUTH_URL: 'https://pxc.example.com' }, 'PXC.example.com'],
    ['an HA_REDIRECT_EXEMPT_HOSTS entry', { ...HA, HA_REDIRECT_EXEMPT_HOSTS: 'node-a' }, 'node-a'],
    ['an install without HA', { VIP: '10.0.0.100' }, '10.0.0.41'],
    ['the break-glass switch', { ...HA, HA_REDIRECT_DISABLED: 'true' }, '10.0.0.41'],
  ])('does not apply to %s', async (_name, env, host) => {
    const { vipRedirectApplies } = await load(env)
    expect(vipRedirectApplies(host)).toBe(false)
  })

  it('probes the VIP on the port the redirect sends the browser to', async () => {
    expect((await load({ ...HA, APP_URL: 'https://10.0.0.100' })).vipTarget()).toEqual({ host: '10.0.0.100', port: 443 })
    expect((await load({ ...HA, APP_URL: 'https://10.0.0.100:8443' })).vipTarget()).toEqual({ host: '10.0.0.100', port: 8443 })
    expect((await load(HA)).vipTarget()).toEqual({ host: '10.0.0.100', port: 3000 })
    expect((await load({})).vipTarget()).toBeNull()
  })
})
