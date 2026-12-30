import { describe, it, expect } from 'vitest'
import {
  K8S_NODE_QUOTA_ERROR, K8S_NODE_COUNT_UNAVAILABLE, nodeQuotaAllows, quotaLevel, quotaRefusalBody, readQuotaRefusal,
  isNodeCountUnavailable, requestNodeCount, readUsage,
} from './nodeQuota'

describe('nodeQuotaAllows', () => {
  it('allows an addition that stays within the quantity', () => {
    expect(nodeQuotaAllows(10, 4, 6)).toBe(true)
    expect(nodeQuotaAllows(10, 4, 7)).toBe(false)
  })
  it('never refuses a removal or no change, even above the quantity', () => {
    expect(nodeQuotaAllows(3, 9, 0)).toBe(true)
    expect(nodeQuotaAllows(3, 9, -2)).toBe(true)
  })
  it('a quantity of 0 allows no addition (never unlimited)', () => {
    expect(nodeQuotaAllows(0, 0, 1)).toBe(false)
  })
})

describe('quotaLevel', () => {
  it('is ok below 80 %, warning from 80 %, full from 100 %', () => {
    expect(quotaLevel(10, 7)).toBe('ok')
    expect(quotaLevel(10, 8)).toBe('warning')
    expect(quotaLevel(10, 10)).toBe('full')
    expect(quotaLevel(10, 14)).toBe('full')
    expect(quotaLevel(50, 39)).toBe('ok')
    expect(quotaLevel(50, 40)).toBe('warning')
  })
  it('a quantity of 0 is full', () => {
    expect(quotaLevel(0, 0)).toBe('full')
  })
})

describe('refusal bodies', () => {
  it('answers exactly the four keys of the contract', () => {
    expect(quotaRefusalBody({ licensed: 10, used: 8, requested: 3 }))
      .toEqual({ error: K8S_NODE_QUOTA_ERROR, licensed: 10, used: 8, requested: 3 })
  })
  it('reads a refusal back, null for anything else', () => {
    expect(readQuotaRefusal({ error: 'K8S_NODE_QUOTA', licensed: 10, used: 8, requested: 3 })).toEqual({ licensed: 10, used: 8, requested: 3 })
    expect(readQuotaRefusal({ error: 'K8S_NODE_QUOTA', licensed: '10' })).toBeNull()
    expect(readQuotaRefusal({ error: 'invalid_request' })).toBeNull()
    expect(readQuotaRefusal(null)).toBeNull()
  })
  it('tells the count-unavailable answer, by its code or its error', () => {
    expect(isNodeCountUnavailable({ error: 'the Kubernetes nodes in use cannot be counted', code: K8S_NODE_COUNT_UNAVAILABLE })).toBe(true)
    expect(isNodeCountUnavailable({ error: K8S_NODE_COUNT_UNAVAILABLE })).toBe(true)
    expect(isNodeCountUnavailable({ error: 'unavailable' })).toBe(false)
    expect(isNodeCountUnavailable(undefined)).toBe(false)
  })
})

describe('requestNodeCount', () => {
  it('counts the control planes and workers of a stored deployment request, 0 when unreadable', () => {
    expect(requestNodeCount(JSON.stringify({ controlPlane: [{}, {}, {}], workers: [{}, {}] }))).toBe(5)
    expect(requestNodeCount(JSON.stringify({ controlPlane: [{}] }))).toBe(1)
    expect(requestNodeCount('')).toBe(0)
    expect(requestNodeCount('not json')).toBe(0)
    expect(requestNodeCount(null)).toBe(0)
  })
})

describe('readUsage', () => {
  it('reads the figures of the provider side, or the full flag of a tenant', () => {
    expect(readUsage({ licensed: 50, used: 40 })).toEqual({ figures: { licensed: 50, used: 40 }, full: false })
    expect(readUsage({ licensed: 50, used: 50 })).toEqual({ figures: { licensed: 50, used: 50 }, full: true })
    expect(readUsage({ full: true })).toEqual({ figures: null, full: true })
    expect(readUsage({ full: false })).toEqual({ figures: null, full: false })
    expect(readUsage(null)).toEqual({ figures: null, full: false })
  })
})
