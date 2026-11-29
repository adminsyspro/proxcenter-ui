import { describe, it, expect } from 'vitest'

import { alertEntityLink, alertLink, alertTimeAgo, translateAlertMessage } from './alertHelpers'

const t = (key: string, values?: Record<string, string | number>) => (values ? `${key}:${JSON.stringify(values)}` : key)

describe('alertLink', () => {
  it('opens the node of a node alert', () => {
    expect(alertLink({ entityType: 'node', connId: 'c1', entityId: 'pve1' })).toBe('/infrastructure/inventory?selectType=node&selectId=c1:pve1')
  })

  it('opens the cluster named by the entity of a cluster alert', () => {
    expect(alertLink({ entityType: 'cluster', connId: 'c1', entityId: 'c2' })).toBe('/infrastructure/inventory?selectType=cluster&selectId=c2')
  })

  it('has nowhere to go without the ids or for another entity', () => {
    expect(alertLink({ entityType: 'node', entityId: 'pve1' })).toBeNull()
    expect(alertLink({ entityType: 'server', connId: 'c1', entityId: 'pbs' })).toBeNull()
  })
})

describe('alertEntityLink', () => {
  it('opens the node of a node alert', () => {
    expect(alertEntityLink({ entityType: 'node', connId: 'c1', entityId: 'pve1' })).toBe('/infrastructure/inventory?selectType=node&selectId=c1:pve1')
  })

  it('opens the cluster of the connection for a cluster alert', () => {
    expect(alertEntityLink({ entityType: 'cluster', connId: 'c1', entityId: 'c2' })).toBe('/infrastructure/inventory?selectType=cluster&selectId=c1')
    expect(alertEntityLink({ entityType: 'cluster', entityId: 'c2' })).toBeNull()
  })
})

describe('alertTimeAgo', () => {
  const now = Date.parse('2026-11-28T12:00:00Z')

  it('counts seconds, minutes, hours then days', () => {
    expect(alertTimeAgo('2026-11-28T11:59:30Z', t, now)).toBe('time.justNow')
    expect(alertTimeAgo('2026-11-28T11:55:00Z', t, now)).toBe('time.minutesAgo:{"count":5}')
    expect(alertTimeAgo('2026-11-28T09:00:00Z', t, now)).toBe('time.hoursAgo:{"count":3}')
    expect(alertTimeAgo('2026-11-26T12:00:00Z', t, now)).toBe('time.daysAgo:{"count":2}')
  })

  it('falls through to the day count on a missing date', () => {
    expect(alertTimeAgo(undefined, t, now)).toBe('time.daysAgo:{"count":null}')
  })
})

describe('translateAlertMessage', () => {
  it('translates a keyed message with its parameters', () => {
    expect(translateAlertMessage({ message: 'raw', i18nKey: 'alerts.x', i18nParams: { node: 'pve1' } }, t)).toBe('alerts.x:{"node":"pve1"}')
    expect(translateAlertMessage({ message: 'raw', i18nKey: 'alerts.y' }, t)).toBe('alerts.y:{}')
  })

  it('keeps the raw message without a key, or when the key cannot be rendered', () => {
    expect(translateAlertMessage({ message: 'raw' }, t)).toBe('raw')
    expect(translateAlertMessage({ message: 'raw', i18nKey: 'bad' }, () => { throw new Error('missing') })).toBe('raw')
    expect(translateAlertMessage(null, t)).toBeUndefined()
  })
})
