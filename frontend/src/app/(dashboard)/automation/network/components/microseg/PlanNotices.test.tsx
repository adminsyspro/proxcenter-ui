/**
 * The notices of the plan: the guests an assignment rule cannot judge yet are listed (the plan itself does not carry
 * them: the membership of the clusters of the policy does).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import type { GuestMembership } from '@/lib/microseg/types'

import { DeferredNotice, deferredNames } from './PlanNotices'

afterEach(cleanup)

const member = (vmid: number, name: string, state: GuestMembership['state']): GuestMembership => ({
  node: 'pve1', type: 'qemu', vmid, name, zone_id: '', origin: '', selections: [], state,
})

describe('deferredNames', () => {
  it('keeps the guests that wait for their OS type or addresses, by name, in name order', () => {
    const byGuest = new Map([
      ['c1/qemu/1', member(1, 'zeta', 'deferred')],
      ['c1/qemu/2', member(2, 'web', 'placed')],
      ['c2/qemu/1', member(1, 'alpha', 'deferred')],
      ['c1/qemu/3', member(3, 'db', 'self_skipped')],
    ])
    expect(deferredNames(byGuest.values())).toEqual(['alpha', 'zeta'])
  })

  it('is empty when nothing waits', () => {
    expect(deferredNames([member(2, 'web', 'placed')])).toEqual([])
  })
})

describe('DeferredNotice', () => {
  it('says on one line which guests wait and that they are placed at the next pass', () => {
    renderWithProviders(<DeferredNotice names={['alpha', 'zeta']} />)
    expect(screen.getByText('2 guests are waiting for their OS type or addresses and will be placed at the next pass: alpha, zeta')).toBeTruthy()
  })

  it('uses the singular for one guest', () => {
    renderWithProviders(<DeferredNotice names={['alpha']} />)
    expect(screen.getByText('1 guest is waiting for its OS type or addresses and will be placed at the next pass: alpha')).toBeTruthy()
  })

  it('cuts a long list and draws nothing for none', () => {
    const many = Array.from({ length: 60 }, (_, i) => `vm${String(i).padStart(2, '0')}`)
    renderWithProviders(<DeferredNotice names={many} />)
    expect(screen.getByText(/^60 guests are waiting .*vm49, \.\.\.$/)).toBeTruthy()
    cleanup()
    const { container } = renderWithProviders(<DeferredNotice names={[]} />)
    expect(container.textContent).toBe('')
  })
})
