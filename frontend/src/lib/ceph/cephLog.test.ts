import { describe, expect, it } from 'vitest'

import { CEPH_LOG_LINES, cephLogStart, parseCephLogLine } from './cephLog'

/* ui#1450: the Logs tab of the Ceph cockpit reads the cluster log of a node (PVE /nodes/{node}/ceph/log). */

describe('parseCephLogLine', () => {
  it('splits a cluster log line into its time, daemon, channel, level and message', () => {
    expect(parseCephLogLine(12, '2026-11-28T17:48:42.159601+0100 mgr.pxc1450-1 (mgr.4108) 1843 : cluster [DBG] pgmap v1597: 33 pgs: 33 active+clean')).toEqual({
      n: 12,
      time: '2026-11-28T17:48:42.159601+0100',
      daemon: 'mgr.pxc1450-1',
      channel: 'cluster',
      level: 'DBG',
      message: 'pgmap v1597: 33 pgs: 33 active+clean',
    })
    expect(parseCephLogLine(1, '2026-11-28T12:14:37.884822+0100 mon.pxc1450-1 (mon.0) 0 : cluster [WRN] Health check failed: 1 osds down (OSD_DOWN)').level).toBe('WRN')
    expect(parseCephLogLine(2, '2026-11-28T12:14:37.884822+0100 mon.a (mon.0) 7 : audit [INF] from=\'client.? \' cmd=[{"prefix": "osd pool create"}]: dispatch').channel).toBe('audit')
  })

  it('keeps a line it cannot read whole, as its message', () => {
    expect(parseCephLogLine(3, 'something else')).toEqual({ n: 3, time: null, daemon: null, channel: null, level: null, message: 'something else' })
  })
})

describe('cephLogStart', () => {
  it('reads the last lines of the file', () => {
    expect(cephLogStart(1993)).toBe(1993 - CEPH_LOG_LINES)
    expect(cephLogStart(120)).toBe(0)
    expect(cephLogStart(0)).toBe(0)
  })
})
