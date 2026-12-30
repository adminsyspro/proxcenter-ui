import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ user: vi.fn(), visible: vi.fn() }))
vi.mock('@/lib/auth/actingUser', () => ({ getActingUser: h.user }))
vi.mock('@/lib/rbac', () => ({ getCurrentGuestRowCheck: async () => h.visible, PERMISSIONS: { VM_VIEW: 'vm.view' } }))

import { deploymentCheck } from './deploymentVisibility'

const row = (config?: unknown) => ({ connectionId: 'prod', node: 'pve1', vmid: 101, config })

beforeEach(() => {
  h.user.mockReset().mockResolvedValue({ id: 'u1' })
  h.visible.mockReset().mockReturnValue(false)
})

describe('deploymentCheck', () => {
  it('shows the deployment of a guest the caller sees', async () => {
    h.visible.mockReturnValue(true)
    expect((await deploymentCheck())(row(null))).toBe(true)
    expect(h.visible).toHaveBeenCalledWith({ connId: 'prod', node: 'pve1', vmid: 101 })
  })

  it('shows a deployment to the account that asked for it, before the guest exists', async () => {
    const check = await deploymentCheck()
    expect(check(row({ requestedBy: 'u1' }))).toBe(true)
    expect([row({ requestedBy: 'u2' }), row({}), row(null), row({ requestedBy: 7 })].map(check)).toEqual([false, false, false, false])
  })

  it('gives an API token nothing beyond its perimeter', async () => {
    h.user.mockResolvedValue(null)
    expect((await deploymentCheck())(row({ requestedBy: 'u1' }))).toBe(false)
  })
})
