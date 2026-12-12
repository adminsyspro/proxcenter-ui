import { describe, expect, it } from 'vitest'
import type { ResourceListItem } from '../types'
import {
  CERT_WARN_DAYS, HONEYCOMB_POD_LIMIT, certCells, conditionCells, nodeCells, podCells, toneCounts,
} from './honeycomb'

const node = (name: string, summary: Record<string, string>): ResourceListItem =>
  ({ kind: 'Node', name, uid: name, createdAt: '', summary: { ready: 'True', unschedulable: 'false', ...summary } })
const pod = (name: string, summary: Record<string, string>, namespace = 'shop'): ResourceListItem =>
  ({ kind: 'Pod', name, namespace, uid: `${namespace}/${name}`, createdAt: '', summary: { phase: 'Running', ready: '1/1', restarts: '0', ...summary } })

describe('nodeCells', () => {
  it('is green when Ready, orange when cordoned, red when not Ready', () => {
    const cells = nodeCells([node('cp-1', {}), node('w-1', { unschedulable: 'true' }), node('w-2', { ready: 'False' })])
    expect(cells.map(c => [c.label, c.tone, c.reason])).toEqual([
      ['cp-1', 'ok', undefined], ['w-1', 'warn', 'nodeCordoned'], ['w-2', 'bad', 'nodeNotReady'],
    ])
    expect(cells[0].target).toEqual({ kind: 'node', name: 'cp-1' })
  })
})

describe('conditionCells', () => {
  it('gives each node its Ready and pressure conditions', () => {
    const cells = conditionCells([node('cp-1', { pressure: 'DiskPressure' }), node('w-1', { ready: 'False' })])
    expect(cells.map(c => [c.label, c.detail, c.tone])).toEqual([
      ['cp-1', 'Ready', 'ok'], ['cp-1', 'MemoryPressure', 'ok'], ['cp-1', 'DiskPressure', 'warn'], ['cp-1', 'PIDPressure', 'ok'],
      ['w-1', 'Ready', 'bad'], ['w-1', 'MemoryPressure', 'ok'], ['w-1', 'DiskPressure', 'ok'], ['w-1', 'PIDPressure', 'ok'],
    ])
    expect(cells[4].reason).toBe('nodeNotReady')
    expect(cells[2].reason).toBe('nodePressure')
  })
})

describe('podCells', () => {
  it('colours a pod the way the problems list ranks it', () => {
    const { cells, grouped } = podCells([
      pod('web', {}),
      pod('job', { phase: 'Succeeded', ready: '0/1' }),
      pod('slow', { ready: '0/1' }),
      pod('wait', { phase: 'Pending', ready: '0/1' }),
      pod('crash', { ready: '0/1', reason: 'CrashLoopBackOff', restarts: '9' }),
      pod('gone', { phase: 'Failed', ready: '0/1' }),
      pod('odd', { phase: 'Unknown', ready: '0/1' }),
    ])
    expect(grouped).toBe(false)
    expect(cells.map(c => [c.label, c.tone, c.reason])).toEqual([
      ['web', 'ok', undefined],
      ['job', 'ok', undefined],
      ['slow', 'warn', 'notReady'],
      ['wait', 'warn', 'pending'],
      ['crash', 'bad', 'crashLoop'],
      ['gone', 'bad', 'podFailed'],
      ['odd', 'unknown', undefined],
    ])
    expect(cells[4].target).toEqual({ kind: 'pod', name: 'crash', namespace: 'shop' })
  })

  it('groups by namespace beyond the limit, each with its worst state and counts', () => {
    const many = Array.from({ length: HONEYCOMB_POD_LIMIT }, (_, i) => pod(`p${i}`, {}, i % 2 ? 'a' : 'b'))
    const { cells, grouped } = podCells([...many, pod('crash', { reason: 'CrashLoopBackOff', ready: '0/1' }, 'a')])
    expect(grouped).toBe(true)
    expect(cells.map(c => [c.label, c.tone, c.counts])).toEqual([
      ['a', 'bad', { total: 76, bad: 1, warn: 0 }],
      ['b', 'ok', { total: 75, bad: 0, warn: 0 }],
    ])
    expect(cells[0].target).toEqual({ kind: 'namespace', name: 'a' })
  })

  it('keeps one cell per pod up to the limit', () => {
    expect(podCells(Array.from({ length: HONEYCOMB_POD_LIMIT }, (_, i) => pod(`p${i}`, {}))).grouped).toBe(false)
  })
})

describe('certCells', () => {
  const now = Date.parse('2026-12-01T00:00:00Z')
  const cert = (id: 'apiserver' | 'ca' | 'client', notAfter: string) => ({ id, subject: 'CN=x', notAfter })

  it('is red once expired, orange within the warning window, green beyond', () => {
    const cells = certCells([
      cert('apiserver', '2026-11-30T00:00:00Z'),
      cert('client', '2026-12-11T00:00:00Z'),
      cert('ca', '2036-01-01T00:00:00Z'),
    ], now)
    expect(cells.map(c => [c.label, c.tone, c.daysLeft])).toEqual([
      ['apiserver', 'bad', -1], ['client', 'warn', 10], ['ca', 'ok', 3318],
    ])
    expect(CERT_WARN_DAYS).toBe(30)
  })

  it('keeps a grey API server cell when its certificate could not be read', () => {
    const cells = certCells([cert('ca', '2036-01-01T00:00:00Z')], now, 'unreachable')
    expect(cells.map(c => [c.label, c.tone, c.reason])).toEqual([['apiserver', 'unknown', 'notRead'], ['ca', 'ok', undefined]])
  })
})

describe('toneCounts', () => {
  it('counts the cells of each state', () => {
    expect(toneCounts(nodeCells([node('a', {}), node('b', { ready: 'False' })]))).toEqual({ ok: 1, warn: 0, bad: 1, unknown: 0 })
  })
})
