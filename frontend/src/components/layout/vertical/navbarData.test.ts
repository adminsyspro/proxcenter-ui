import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DRSRecommendation } from '@/lib/orchestrator/client'

import {
  alertCounts,
  alertRows,
  createTimeAgo,
  drsRows,
  getInitials,
  haBadge,
  licenseRows,
  limitPendingRecommendations,
  reportRows,
  updateRow
} from './navbarData'
import type { NamedAlert } from './navbarData'

const t = (key: string, values?: Record<string, string | number>) => (values ? `${key} ${JSON.stringify(values)}` : key)

const alert = (over: Partial<NamedAlert> = {}): NamedAlert => ({
  id: 'a1', connection_id: 'c1', type: 'cpu', severity: 'critical', status: 'active', resource: 'node/pve1', resource_type: 'node',
  resource_id: 0, message: 'CPU high', current_value: 95, threshold: 90, unit: '%', occurrences: 3, first_seen_at: '2026-12-25T10:00:00Z',
  last_seen_at: '2026-12-25T11:00:00Z', created_at: '', updated_at: '', ...over
})

const rec = (over: Partial<DRSRecommendation> = {}): DRSRecommendation => ({
  id: 'r1', connection_id: 'c1', vmid: 101, vm_name: 'web-01', source_node: 'pve1', target_node: 'pve2', reason: '',
  priority: 'high', score: 10, created_at: '', status: 'pending', ...over
})

describe('user initials', () => {
  it('takes the first letters of the first two words, whatever the spacing', () => {
    expect(getInitials('Jane Doe', null)).toBe('JD')
    expect(getInitials('Jane  Doe ', null)).toBe('JD')
  })

  it('takes two letters of a single word, with or without a trailing space', () => {
    expect(getInitials('jane', null)).toBe('JA')
    expect(getInitials('jane ', null)).toBe('JA')
  })

  it('falls back to the email, then to a letter', () => {
    expect(getInitials(null, 'ops@example.com')).toBe('OP')
    expect(getInitials('  ', 'ops@example.com')).toBe('OP')
    expect(getInitials()).toBe('U')
  })
})

describe('elapsed time', () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-25T12:00:00Z') }) })
  afterEach(() => { vi.useRealTimers() })

  it('picks the unit from the age', () => {
    const timeAgo = createTimeAgo(t)

    expect(timeAgo(null)).toBe('')
    expect(timeAgo('2026-12-25T11:59:30Z')).toBe('time.justNow')
    expect(timeAgo('2026-12-25T11:55:00Z')).toBe('time.minutesAgo {"count":5}')
    expect(timeAgo('2026-12-25T09:00:00Z')).toBe('time.hoursAgo {"count":3}')
    expect(timeAgo('2026-12-23T12:00:00Z')).toBe('time.daysAgo {"count":2}')
  })
})

describe('alerts of the bell', () => {
  it('shortens the severity and names the resource', () => {
    const rows = alertRows([
      alert({ resource_name: 'pve1' }),
      alert({ id: 'a2', severity: 'warning' }),
      alert({ id: 'a3', severity: 'info', resource: '', occurrences: 0 })
    ])

    expect(rows.map(r => r.severity)).toEqual(['crit', 'warn', 'info'])
    expect(rows.map(r => r.source)).toEqual(['pve1 (node/pve1)', 'node/pve1', 'c1'])
    expect(rows.map(r => r.occurrences)).toEqual([3, 3, 1])
  })

  it('counts from the summary, or from the listed alerts without one', () => {
    const alerts = [alert(), alert({ severity: 'warning' }), alert({ severity: 'warning' })]

    expect(alertCounts({ critical: 7 }, alerts)).toEqual({ crit: 7, warn: 0 })
    expect(alertCounts(undefined, alerts)).toEqual({ crit: 1, warn: 2 })
  })
})

describe('licence rows', () => {
  const none = { expiration: null, nodeLimit: null, binding: null, connection: null, cloned: null, lease: null }

  it('says nothing without a status, or on a healthy licence', () => {
    expect(licenseRows(null, t)).toEqual(none)
    expect(licenseRows({ licensed: true, days_remaining: 200, connection: { available: true, status: 'connected' } }, t)).toEqual(none)
  })

  it('warns of the expiry, critical in the last week', () => {
    expect(licenseRows({ licensed: true, expiration_warn: true, days_remaining: 20 }, t).expiration).toMatchObject({ severity: 'warn', id: 'license-expiration' })
    expect(licenseRows({ licensed: true, expiration_warn: true, days_remaining: 7 }, t).expiration?.severity).toBe('crit')
    expect(licenseRows({ licensed: true, expiration_warn: true, days_remaining: 0 }, t).expiration).toBeNull()
  })

  it('reports an exceeded node limit and a licence of another install', () => {
    const rows = licenseRows({ node_status: { exceeded: true, current_nodes: 5, max_nodes: 3 }, binding_error: 'mismatch' }, t)

    expect(rows.nodeLimit?.message).toBe('license.nodeLimitExceeded {"current":5,"max":3}')
    expect(rows.binding?.severity).toBe('crit')
  })

  it('warns after three failed check-ins, never on an air-gapped instance', () => {
    const connection = { available: true, status: 'disconnected', consecutive_failures: 3 }

    expect(licenseRows({ connection }, t).connection?.message).toBe('license.connectionFailing {"count":3}')
    expect(licenseRows({ connection: { ...connection, consecutive_failures: 2 } }, t).connection).toBeNull()
    expect(licenseRows({ connection, offline: true }, t).connection).toBeNull()
  })

  it('reports a cloned connection and an ended lease', () => {
    expect(licenseRows({ connection: { available: true, status: 'cloned' } }, t).cloned?.message).toBe('license.connectionCloned')
    expect(licenseRows({ lease_error: 'expired' }, t).lease?.id).toBe('license-lease')
  })
})

describe('update row', () => {
  it('shows up only when a newer version exists', () => {
    expect(updateRow(null, t)).toBeNull()
    expect(updateRow({ updateAvailable: false, latestVersion: '1.6.0', releaseUrl: null }, t)).toBeNull()
    expect(updateRow({ updateAvailable: true, latestVersion: '1.6.1', releaseUrl: 'https://example.com/r' }, t))
      .toMatchObject({ message: 'about.newVersionAvailable {"version":"1.6.1"}', releaseUrl: 'https://example.com/r' })
  })
})

describe('DRS rows', () => {
  it('keeps the best pending recommendations of each cluster', () => {
    const kept = limitPendingRecommendations([
      rec({ id: 'low', score: 1 }), rec({ id: 'best', score: 9 }), rec({ id: 'mid', score: 5 }),
      rec({ id: 'done', status: 'executed', score: 99 }), rec({ id: 'other', connection_id: 'c2', score: 2 })
    ], 2)

    expect(kept.map(r => r.id)).toEqual(['best', 'mid', 'other'])
  })

  it('maps the priority to a severity', () => {
    const rows = drsRows([rec({ priority: 'critical' }), rec(), rec({ priority: 'low' })], t)

    expect(rows.map(r => r.severity)).toEqual(['crit', 'warn', 'info'])
    expect(rows[0].message).toBe('drs.recommendationNotif {"vm":"web-01","source":"pve1","target":"pve2"}')
  })
})

describe('report rows', () => {
  it('warns of a failed report', () => {
    const item = { taskId: 't1', label: 'ISO', finishedAt: 0 }

    expect(reportRows([{ ...item, status: 'done' }, { ...item, status: 'error' }]).map(r => r.severity)).toEqual(['info', 'warn'])
  })
})

describe('HA badge', () => {
  const members = [{ name: 'a', state: 'running' }, { name: 'b', state: 'running' }, { name: 'c', state: 'running' }]
  const node = (name: string, maintenance = false) => ({ name, maintenance })

  it('is healthy with every member, degraded with two, critical below', () => {
    expect(haBadge(members, [], t).level).toBe('healthy')
    expect(haBadge(members, [node('a', true), node('b')], t).level).toBe('degraded')
    expect(haBadge(members, [node('a', true), node('b', true)], t).level).toBe('critical')
  })

  it('expects three members when none is reported', () => {
    expect(haBadge([], [], t)).toMatchObject({ level: 'critical', label: 'ha.critical {"running":0,"total":3}' })
  })
})
