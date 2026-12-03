/**
 * The zone list reads the orchestrator's placement of the guests of every cluster of the policy from the start, not
 * once the guest list has answered: the members are never first drawn from their tags, then moved by the rules.
 */

import { describe, expect, it, vi } from 'vitest'

import { screen } from '@/__tests__/setup/renderWithProviders'

import { GUESTS_ROUTE, REVISION_HEAD, mock, policy, renderTab, reply } from './microsegTestKit'
import { installFreshMocks, web } from './policyTestKit'

const seen = vi.hoisted(() => ({ ids: [] as string[][] }))

vi.mock('./useMembership', async importOriginal => {
  const actual = await importOriginal<typeof import('./useMembership')>()
  return {
    ...actual,
    useMembership: (ids?: readonly string[]) => {
      seen.ids.push([...(ids ?? [])])
      return actual.useMembership(ids)
    },
  }
})

installFreshMocks()

describe('zone list membership', () => {
  it('asks for the membership of the cluster while the guest list is still loading', async () => {
    seen.ids = []
    window.localStorage.setItem('microseg.subTab', 'policy')
    mock.routes['GET /policy'] = () => reply(200, policy({ zones: [web()], last_revision: REVISION_HEAD }))
    // The guest list never answers.
    mock.routes[`GET ${GUESTS_ROUTE}`] = () => new Promise(() => undefined)
    renderTab()
    expect(await screen.findByRole('listitem', { name: 'web' })).toBeTruthy()
    expect(seen.ids.length).toBeGreaterThan(0)
    for (const ids of seen.ids) expect(ids).toEqual(['c1'])
  })
})
