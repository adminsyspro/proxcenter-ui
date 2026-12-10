/**
 * The Emergency DR tab sums each recovery plan on one line and opens first
 * what needs the operator: the pure rules behind that, apart from the render.
 */

import { describe, expect, it } from 'vitest'

import type { RecoveryPlan } from '@/lib/orchestrator/site-recovery.types'

import { buildGroups, defaultOpen, isStarted, needsAttention, type DRReadyVM } from './emergencyGroups'

const NOW = Date.parse('2026-12-09T12:00:00Z')
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString()

function vm(overrides: Partial<DRReadyVM> = {}): DRReadyVM {
  return {
    vmId: 100,
    vmName: 'web-01',
    targetVmId: 5100,
    sourceCluster: 'src',
    targetCluster: 'dst',
    jobId: 'job-1',
    jobStatus: 'synced',
    lastSync: ago(60),
    rpoTarget: 900,
    ...overrides,
  }
}

function plan(id: string, overrides: Partial<RecoveryPlan> = {}): RecoveryPlan {
  return {
    id,
    name: id,
    description: '',
    status: 'ready',
    source_cluster: 'src',
    target_cluster: 'dst',
    vms: [],
    last_test: null,
    last_failover: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

describe('isStarted', () => {
  it('counts a running and a paused replica as started, nothing else', () => {
    expect(isStarted('running')).toBe(true)
    expect(isStarted('paused')).toBe(true)
    expect(isStarted('stopped')).toBe(false)
    expect(isStarted(undefined)).toBe(false)
  })
})

describe('needsAttention', () => {
  it('leaves alone a ready plan whose guests synced within their RPO', () => {
    expect(needsAttention(plan('A'), [vm()], NOW)).toBe(false)
  })

  it('flags a plan that is no longer ready', () => {
    expect(needsAttention(plan('A', { status: 'failed_over' }), [vm()], NOW)).toBe(true)
  })

  it('flags a plan with a guest whose job is in error', () => {
    expect(needsAttention(plan('A'), [vm({ jobStatus: 'error' })], NOW)).toBe(true)
  })

  it('flags a plan with a guest of its own DR state', () => {
    expect(needsAttention(plan('A'), [vm({ guestState: 'failed_over' })], NOW)).toBe(true)
  })

  it('flags a guest whose last sync is older than its RPO', () => {
    expect(needsAttention(plan('A'), [vm({ lastSync: ago(1000), rpoTarget: 900 })], NOW)).toBe(true)
  })

  it('does not flag a ready plan only because a test runs on the DR site', () => {
    expect(needsAttention(plan('A', { active_test_execution_id: 'exec-test' }), [vm({ planActiveTest: true })], NOW)).toBe(false)
  })

  it('does not flag a guest that has never synced yet', () => {
    expect(needsAttention(plan('A'), [vm({ lastSync: null })], NOW)).toBe(false)
  })

  it('judges the standalone guests on their own rows only', () => {
    expect(needsAttention(null, [vm()], NOW)).toBe(false)
    expect(needsAttention(null, [vm({ jobStatus: 'partial' })], NOW)).toBe(true)
  })
})

describe('buildGroups', () => {
  const replicaState = (v: DRReadyVM) => ({ 1: 'running', 2: 'paused', 3: 'stopped' } as Record<number, string>)[v.vmId]

  const groups = () => buildGroups(
    {
      B: { plan: plan('B'), vms: [vm({ vmId: 1, rpoTarget: 900, lastSync: ago(120) }), vm({ vmId: 2, rpoTarget: 300, lastSync: ago(30) })] },
      A: { plan: plan('A'), vms: [vm({ vmId: 3 })] },
      Z: { plan: plan('Z', { status: 'failed_over' }), vms: [vm({ vmId: 4 })] },
    },
    [vm({ vmId: 5 })],
    replicaState,
    NOW,
  )

  it('lists the plans that need attention first, then by name, and the standalone guests last', () => {
    expect(groups().map(g => g.key)).toEqual(['Z', 'A', 'B', 'standalone'])
  })

  it('sums each plan: replicas started, oldest sync and shortest RPO', () => {
    const b = groups().find(g => g.key === 'B')!

    expect(b.replicasStarted).toBe(2)
    expect(b.oldestSync).toBe(ago(120))
    expect(b.shortestRpo).toBe(300)
  })

  it('reports no oldest sync when one guest has never synced', () => {
    const [g] = buildGroups({ A: { plan: plan('A'), vms: [vm(), vm({ vmId: 2, lastSync: null })] } }, [], replicaState, NOW)

    expect(g.oldestSync).toBeNull()
  })

  it('has no standalone group when every guest is in a plan', () => {
    const keys = buildGroups({ A: { plan: plan('A'), vms: [vm()] } }, [], replicaState, NOW).map(g => g.key)

    expect(keys).toEqual(['A'])
  })

  it('carries the plan, or null for the standalone guests', () => {
    const all = groups()

    expect(all[0].plan?.id).toBe('Z')
    expect(all[3].plan).toBeNull()
  })
})

describe('defaultOpen', () => {
  const replicaState = () => undefined

  it('opens the groups that need attention only', () => {
    const groups = buildGroups(
      { A: { plan: plan('A'), vms: [vm()] }, Z: { plan: plan('Z', { status: 'failed_over' }), vms: [vm({ vmId: 2 })] } },
      [],
      replicaState,
      NOW,
    )

    expect([...defaultOpen(groups)]).toEqual(['Z'])
  })

  it('opens the only group on screen, healthy or not', () => {
    expect([...defaultOpen(buildGroups({}, [vm()], replicaState, NOW))]).toEqual(['standalone'])
  })

  it('opens nothing when several healthy plans are listed', () => {
    const groups = buildGroups({ A: { plan: plan('A'), vms: [vm()] }, B: { plan: plan('B'), vms: [vm({ vmId: 2 })] } }, [], replicaState, NOW)

    expect(defaultOpen(groups).size).toBe(0)
  })
})

describe('buildGroups clock', () => {
  it('judges lateness against the clock it is given, not the wall clock', () => {
    const [late] = buildGroups({ A: { plan: plan('A'), vms: [vm({ lastSync: ago(60), rpoTarget: 900 })] } }, [], () => undefined, NOW + 3600_000)

    expect(late.attention).toBe(true)
  })
})

describe('buildGroups severity', () => {
  it('lists a failed over plan before one in error, before one only late, before the healthy ones', () => {
    const keys = buildGroups(
      {
        'A-late': { plan: plan('A-late'), vms: [vm({ vmId: 1, lastSync: ago(1000), rpoTarget: 900 })] },
        'B-over': { plan: plan('B-over', { status: 'failed_over' }), vms: [vm({ vmId: 2 })] },
        'C-error': { plan: plan('C-error'), vms: [vm({ vmId: 3, jobStatus: 'error' })] },
        'D-ok': { plan: plan('D-ok'), vms: [vm({ vmId: 4 })] },
        'E-guest': { plan: plan('E-guest'), vms: [vm({ vmId: 5, guestState: 'failing_back' })] },
      },
      [vm({ vmId: 6, lastSync: ago(5000), rpoTarget: 900 })],
      () => undefined,
      NOW,
    ).map(g => g.key)

    expect(keys).toEqual(['B-over', 'E-guest', 'C-error', 'A-late', 'D-ok', 'standalone'])
  })

  it('ranks a plan that is neither ready nor failed over (degraded) with the errors', () => {
    const keys = buildGroups(
      {
        'A-late': { plan: plan('A-late'), vms: [vm({ vmId: 1, lastSync: ago(1000), rpoTarget: 900 })] },
        'Z-degraded': { plan: plan('Z-degraded', { status: 'degraded' }), vms: [vm({ vmId: 2 })] },
      },
      [],
      () => undefined,
      NOW,
    ).map(g => g.key)

    expect(keys).toEqual(['Z-degraded', 'A-late'])
  })
})
