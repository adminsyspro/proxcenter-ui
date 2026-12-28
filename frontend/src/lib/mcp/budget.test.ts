import { beforeEach, describe, expect, it } from 'vitest'

import { ToolBudgetError } from '@/lib/tools/types'

import {
  _resetToolBudgets, auditsRefusal, CVE_SCAN_INTERVAL_MS, PVE_READS_BURST, PVE_READS_PER_MIN, TOOL_CALLS_BURST, TOOL_CALLS_PER_MIN, toolBudget, toolCallWait,
} from './budget'

let now = 1_000_000_000
const budgetOf = (token: string) => toolBudget(token, () => now)

/** Reads granted to a caller asking 8 at a time, as the Ceph status does, twice a second for a minute. */
function readsInOneMinute(token: string): number {
  let granted = 0
  for (let i = 0; i < 120; i++) {
    try {
      budgetOf(token).reserve('c1', 8)
      granted += 8
    } catch {
      // refused
    }
    now += 500
  }
  return granted
}

beforeEach(() => _resetToolBudgets())

describe('toolBudget', () => {
  it('is sized on the lab measure of roadmap#284', () => {
    expect(PVE_READS_PER_MIN).toBe(60)
    // The maintenance state of 12 hosts, the largest call of one cluster.
    expect(PVE_READS_BURST).toBeGreaterThanOrEqual(36)
  })

  it('holds a looping agent to the burst then the rate', () => {
    expect(readsInOneMinute('tok')).toBeLessThanOrEqual(PVE_READS_BURST + PVE_READS_PER_MIN)
    expect(readsInOneMinute('tok')).toBeLessThanOrEqual(PVE_READS_PER_MIN + 8)
  })

  it('grants a group whole or not at all, and says when to come back', () => {
    const budget = budgetOf('tok')
    budget.reserve('c1', 36)
    expect(() => budget.reserve('c1', 8)).toThrow(ToolBudgetError)
    expect(budget.refusal?.message).toContain('in 4 s')
    // The refused group took nothing.
    budget.reserve('c1', 4)
    now += 8_000
    budgetOf('tok').reserve('c1', 8)
  })

  it('counts per token and per cluster, across the calls of a token', () => {
    budgetOf('tok').reserve('c1', PVE_READS_BURST)
    expect(() => budgetOf('tok').reserve('c1', 1)).toThrow(ToolBudgetError)
    expect(() => budgetOf('tok').reserve('c2', 8)).not.toThrow()
    expect(() => budgetOf('other').reserve('c1', 8)).not.toThrow()
  })

  it('makes the next reads wait for a cost known only afterwards, even across an idle sweep', () => {
    const budget = budgetOf('tok')
    budget.reserve('c1', 0)
    // 1 000 VMs on GPU hosts: the report cost far more than the burst.
    budget.charge('c1', PVE_READS_BURST + 1_000)
    expect(() => budgetOf('tok').reserve('c1', 0)).toThrow('Try again in 1000 s')
    expect(() => budgetOf('tok').reserve('c2', 8)).not.toThrow()
    now += 11 * 60_000
    expect(() => budgetOf('tok').reserve('c1', 0)).toThrow(ToolBudgetError)
    now += 6 * 60_000
    expect(() => budgetOf('tok').reserve('c1', 0)).not.toThrow()
  })

  it('bounds the calls of a token, whatever the tools, and audits one refusal a minute', () => {
    for (let i = 0; i < TOOL_CALLS_BURST; i++) expect(toolCallWait('tok', now)).toBe(0)
    expect(toolCallWait('tok', now)).toBe(1)
    expect(toolCallWait('other', now)).toBe(0)
    now += 60_000
    let granted = 0
    for (let i = 0; i < 500; i++) if (toolCallWait('tok', now) === 0) granted++
    expect(granted).toBe(TOOL_CALLS_PER_MIN)

    expect([auditsRefusal('tok', now), auditsRefusal('tok', now + 1_000), auditsRefusal('tok', now + 62_000)]).toEqual([true, false, true])
  })

  it('starts one CVE scan per interval', () => {
    budgetOf('tok').reserveScan()
    expect(() => budgetOf('tok').reserveScan()).toThrow('5 minutes')
    now += CVE_SCAN_INTERVAL_MS
    expect(() => budgetOf('tok').reserveScan()).not.toThrow()
  })
})
