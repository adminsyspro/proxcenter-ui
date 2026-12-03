import { describe, expect, it } from 'vitest'

import { autoResolveWhere, unreadAlertScope } from './unreadSources'

const seenBefore = new Date('2026-12-03T08:00:00Z')

describe('unreadAlertScope', () => {
  it('holds back the alerts of the connections that could not be read, by name and by id', () => {
    expect(unreadAlertScope([
      { conn: { id: 'c-prod', name: 'PVE-PROD' }, read: true },
      { conn: { id: 'c-dr', name: 'PVE-DR' }, read: false },
      { conn: { id: 'c-pbs', name: null }, read: false },
    ])).toEqual({ sources: ['c-dr', 'PVE-DR', 'c-pbs'], entityIds: ['c-dr', 'c-pbs'] })
  })

  it('holds back nothing when every connection was read', () => {
    expect(unreadAlertScope([{ conn: { id: 'c', name: 'C' }, read: true }])).toEqual({ sources: [], entityIds: [] })
  })
})

describe('autoResolveWhere', () => {
  it('keeps the former query when every connection was read', () => {
    expect(autoResolveWhere(['f1'], seenBefore, { sources: [], entityIds: [] })).toEqual({
      status: 'active',
      fingerprint: { notIn: ['f1'] },
      lastSeenAt: { lt: seenBefore },
    })
    expect(autoResolveWhere([], seenBefore, { sources: [], entityIds: [] })).toEqual({
      status: 'active',
      lastSeenAt: { lt: seenBefore },
    })
  })

  it('leaves out the alerts of an unread connection, rows without entity included', () => {
    expect(autoResolveWhere(['f1'], seenBefore, { sources: ['c-dr', 'PVE-DR'], entityIds: ['c-dr'] })).toEqual({
      status: 'active',
      fingerprint: { notIn: ['f1'] },
      lastSeenAt: { lt: seenBefore },
      AND: [
        { source: { notIn: ['c-dr', 'PVE-DR'] } },
        { OR: [{ entityId: null }, { entityId: { notIn: ['c-dr'] } }] },
      ],
    })
  })
})
