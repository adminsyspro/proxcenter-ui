import { describe, it, expect, vi, beforeEach } from 'vitest'

const principalMock = vi.fn()
const actAsMock = vi.fn()
const exposureMock = vi.fn()
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => principalMock() }))
vi.mock('../relay/actAs', () => ({
  actAsUser: (...a: unknown[]) => actAsMock(...a),
  writableNamespaces: (g: { namespaces: Record<string, string> }) => Object.entries(g.namespaces).filter(([, role]) => role !== 'view').map(([ns]) => ns),
}))
vi.mock('./exposure', async (orig) => ({ ...(await orig<typeof import('./exposure')>()), getMemberExposure: (...a: unknown[]) => exposureMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

import { memberApplyOf } from './memberApply'

const scope = (...namespaces: string[]) => ({ all: false as const, namespaces: new Set(namespaces), projects: [{ id: 'p1', name: 'web' }] })
const AS = { user: 'proxcenter:user:dev@lab.test', groups: ['proxcenter:ns:web-prod:edit'] }
const session = { kind: 'session', userId: 'u1', userEmail: 'dev@lab.test', tenantId: 't1' }

beforeEach(() => {
  principalMock.mockReset().mockResolvedValue({ ok: true, principal: session })
  actAsMock.mockReset().mockResolvedValue({ ok: true, as: AS, grants: { cluster: null, namespaces: { 'web-prod': 'edit', 'web-staging': 'view', 'other-team': 'admin' } } })
  exposureMock.mockReset().mockResolvedValue({ nodePort: false, loadBalancer: true })
})

describe('memberApplyOf', () => {
  it('gives the identity to act as, the namespaces it writes in and those it only reads, and the exposures allowed', async () => {
    const r = await memberApplyOf('t1', 'c1', scope('web-prod', 'web-staging'))
    expect(r).toEqual({ ok: true, member: { as: AS, namespaces: new Set(['web-prod']), readOnly: new Set(['web-staging']), exposures: new Set(['LoadBalancer']) } })
    expect(actAsMock).toHaveBeenCalledWith('t1', 'c1', { id: 'u1', email: 'dev@lab.test' })
    expect(exposureMock).toHaveBeenCalledWith('t1', 'c1')
  })

  it('never widens the scope: a namespace its Kubernetes role writes in but k8s.manage does not cover stays out', async () => {
    const r = await memberApplyOf('t1', 'c1', scope('web-prod'))
    expect(r.ok && [...r.member.namespaces]).toEqual(['web-prod'])
    expect(r.ok && r.member.readOnly?.size).toBe(0)
  })

  it('follows the cluster\'s exposure setting', async () => {
    exposureMock.mockResolvedValue({ nodePort: true, loadBalancer: false })
    const r = await memberApplyOf('t1', 'c1', scope('web-prod'))
    expect(r.ok && r.member.exposures).toEqual(new Set(['NodePort']))
  })

  it('reads only when its role writes in none of its namespaces', async () => {
    expect(await memberApplyOf('t1', 'c1', scope('web-staging'))).toEqual({ ok: false, code: 'member_read_only', status: 403 })
    expect(exposureMock).not.toHaveBeenCalled()
  })

  it.each([
    ['impersonation_off', 403], ['no_rights', 403], ['too_many_namespaces', 403], ['bindings_failed', 502],
  ] as const)('passes on why it cannot act as itself (%s)', async (code, status) => {
    actAsMock.mockResolvedValue({ ok: false, code, status })
    expect(await memberApplyOf('t1', 'c1', scope('web-prod'))).toEqual({ ok: false, code, status })
  })

  it.each([
    ['an API token', { ok: true, principal: { kind: 'token', userId: 'u1', userEmail: 'dev@lab.test' } }],
    ['a session without a user', { ok: true, principal: { kind: 'session', userId: null, userEmail: 'dev@lab.test' } }],
    ['a session without an email', { ok: true, principal: { kind: 'session', userId: 'u1', userEmail: '' } }],
    ['nobody', { ok: false }],
  ])('refuses %s before asking the cluster anything', async (_label, principal) => {
    principalMock.mockResolvedValue(principal)
    expect(await memberApplyOf('t1', 'c1', scope('web-prod'))).toEqual({ ok: false, code: 'not_a_session', status: 403 })
    expect(actAsMock).not.toHaveBeenCalled()
  })
})
