/*
   The cluster log of Ceph, as PVE serves it (GET /nodes/{node}/ceph/log, the
   lines of /var/log/ceph/ceph.log, numbered from 1). The Logs tab of the
   cockpit reads its last lines (ui#1450). Client-safe: no server import.
*/

/** Lines read at a time: the end of the file. */
export const CEPH_LOG_LINES = 500

export type CephLogLevel = 'DBG' | 'INF' | 'WRN' | 'ERR' | 'SEC'

export interface CephLogEntry {
  n: number
  time: string | null
  daemon: string | null
  /** `cluster`, or `audit` for the commands run against the cluster. */
  channel: string | null
  level: CephLogLevel | null
  message: string
}

// 2026-11-28T17:48:42.159601+0100 mgr.pve1 (mgr.4108) 1843 : cluster [DBG] pgmap v1597: ...
const LINE = /^(\S+)\s+(\S+)\s+\([^)]*\)\s+\d+\s*:\s*(\w+)\s+\[(DBG|INF|WRN|ERR|SEC)\]\s?(.*)$/

export function parseCephLogLine(n: number, text: string): CephLogEntry {
  const m = LINE.exec(text)
  if (!m) return { n, time: null, daemon: null, channel: null, level: null, message: text }
  return { n, time: m[1], daemon: m[2], channel: m[3], level: m[4] as CephLogLevel, message: m[5] }
}

/** First line to read so that the read ends on the last one. */
export function cephLogStart(total: number): number {
  return Math.max(0, total - CEPH_LOG_LINES)
}
