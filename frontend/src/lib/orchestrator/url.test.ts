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

  // ui#1559: port 1 is on fetch's list of bad ports. fetch refused it before
  // any connection, with no error code, so executeSSH read the failure as a
  // lost response and never fell back to its own SSH connection.
  it('refuses the connection like a closed port, which fetch does not block', async () => {
    const { ORCHESTRATOR_URL } = await load({ ORCHESTRATOR_URL: undefined, NODE_ENV: 'production' })
    const { isOrchestratorNotReachedError } = await import('@/lib/ssh/exec')
    const error = await fetch(`${ORCHESTRATOR_URL}/api/v1/ssh/exec`, { method: 'POST' }).then(() => null, (e: unknown) => e)

    expect((error as { cause?: { code?: string } })?.cause?.code).toBe('ECONNREFUSED')
    expect(isOrchestratorNotReachedError(error)).toBe(true)
  })

  it('says whether an orchestrator is configured', async () => {
    expect((await load({ ORCHESTRATOR_URL: undefined, NODE_ENV: 'production' })).hasOrchestrator()).toBe(false)
    expect((await load({ ORCHESTRATOR_URL: 'http://orchestrator:8080', NODE_ENV: 'production' })).hasOrchestrator()).toBe(true)
    expect((await load({ ORCHESTRATOR_URL: undefined, NODE_ENV: 'development' })).hasOrchestrator()).toBe(true)
  })

  it('stays the local orchestrator of a development server', async () => {
    const { ORCHESTRATOR_URL } = await load({ ORCHESTRATOR_URL: undefined, NODE_ENV: 'development' })

    expect(ORCHESTRATOR_URL).toBe('http://localhost:8080')
  })
})
