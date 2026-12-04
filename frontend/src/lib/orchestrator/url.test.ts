import { afterEach, describe, expect, it, vi } from 'vitest'

async function load(env: Record<string, string | undefined>) {
  vi.resetModules()
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) vi.stubEnv(key, undefined as unknown as string)
    else vi.stubEnv(key, value)
  }

  return import('./url')
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('where the orchestrator answers', () => {
  it('is the configured address', async () => {
    const { ORCHESTRATOR_URL, orchestratorUrl } = await load({ ORCHESTRATOR_URL: 'http://orchestrator:8080', NODE_ENV: 'production' })

    expect(ORCHESTRATOR_URL).toBe('http://orchestrator:8080')
    expect(orchestratorUrl()).toBe('http://orchestrator:8080')
  })

  // Community, native packages: localhost:8080 is a port of the host, where
  // another program would receive the SSH credentials of the nodes.
  it('is an address nothing can answer on when no orchestrator is configured', async () => {
    const { ORCHESTRATOR_URL } = await load({ ORCHESTRATOR_URL: undefined, NODE_ENV: 'production' })
    const url = new URL(ORCHESTRATOR_URL)

    expect(url.hostname).toBe('127.0.0.1')
    expect(Number(url.port)).toBeLessThan(1024)
    expect(ORCHESTRATOR_URL).not.toContain('8080')
  })

  it('stays the local orchestrator of a development server', async () => {
    const { ORCHESTRATOR_URL } = await load({ ORCHESTRATOR_URL: undefined, NODE_ENV: 'development' })

    expect(ORCHESTRATOR_URL).toBe('http://localhost:8080')
  })
})
