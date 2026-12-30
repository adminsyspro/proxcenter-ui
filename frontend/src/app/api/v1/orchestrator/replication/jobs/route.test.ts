import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

const checkPermissionMock = vi.fn()
const getTenantConnectionIdsMock = vi.fn()
const createReplicationJobMock = vi.fn()

vi.mock('@/lib/rbac', () => ({
  checkPermission: (...args: unknown[]) => checkPermissionMock(...args),
  PERMISSIONS: {
    AUTOMATION_VIEW: 'automation.view',
    AUTOMATION_MANAGE: 'automation.manage',
  },
}))

vi.mock('@/lib/tenant', () => ({
  getTenantConnectionIds: () => getTenantConnectionIdsMock(),
}))

// The real parseOrchestratorError, so the relay of status and message is
// exercised for real; only the network-facing client factory is stubbed.
vi.mock('@/lib/orchestrator/client', async importActual => {
  const actual = await importActual<typeof import('@/lib/orchestrator/client')>()

  return {
    ...actual,
    getOrchestratorClient: () => ({
      createReplicationJob: (...args: unknown[]) => createReplicationJobMock(...args),
    }),
  }
})

import { POST } from './route'

const route = POST as unknown as Parameters<typeof callRoute>[0]
const body = { source_cluster: 'conn-src', target_cluster: 'conn-dst', vm_ids: [9922] }
const BIND_REFUSAL = 'CT 9922 (r9lxc-bind) cannot be replicated: mp0 is a bind mount (/srv/r9bind). Only mount points on a Proxmox storage can be replicated; remove the bind or device mount points, or leave this container out of the job.'

// The exact shape orchestratorFetch throws for a non-OK upstream response.
function upstreamError(status: number, message: string) {
  return new Error(`Orchestrator ${status}: ${JSON.stringify({ error: message })}`)
}

const postJob = () => callRoute(route, { method: 'POST', body })

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  checkPermissionMock.mockReset().mockResolvedValue(null)
  getTenantConnectionIdsMock.mockReset().mockResolvedValue(new Set(['conn-src', 'conn-dst']))
  createReplicationJobMock.mockReset().mockResolvedValue({ data: { id: 'job-1', ...body } })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('POST /api/v1/orchestrator/replication/jobs', () => {
  it('returns the created job', async () => {
    const res = await postJob()

    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ id: 'job-1', ...body })
    expect(createReplicationJobMock).toHaveBeenCalledWith(body)
  })

  it('relays the orchestrator refusal of a container with a bind mount, status and message', async () => {
    createReplicationJobMock.mockRejectedValue(upstreamError(400, BIND_REFUSAL))

    const res = await postJob()

    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: BIND_REFUSAL })
  })

  it('relays a 502 when the orchestrator cannot read a container config', async () => {
    createReplicationJobMock.mockRejectedValue(upstreamError(502, 'cannot read the config of CT 9922: ssh: handshake failed'))

    const res = await postJob()

    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'cannot read the config of CT 9922: ssh: handshake failed' })
  })

  it('still answers 500 when the failure is not an orchestrator answer', async () => {
    createReplicationJobMock.mockRejectedValue(new Error('socket hang up'))

    const res = await postJob()

    expect(res.status).toBe(500)
    expect(await readJson(res)).toEqual({ error: 'socket hang up' })
  })

  it('refuses a cluster outside the tenant without asking the orchestrator', async () => {
    getTenantConnectionIdsMock.mockResolvedValue(new Set(['conn-dst']))

    const res = await postJob()

    expect(res.status).toBe(404)
    expect(createReplicationJobMock).not.toHaveBeenCalled()
  })
})
