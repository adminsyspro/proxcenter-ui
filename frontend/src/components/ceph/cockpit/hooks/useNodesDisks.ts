'use client'

import { useEffect, useState } from 'react'

import type { FreeDisk } from '@/lib/ceph/freeDisks'
import { cephDisksUrl } from '@/lib/ceph/provisionClient'
import type { SshVerdict } from '../provisionTask'

/*
   The disks an OSD can go on, per node (ui#1450): GET .../ceph/disks gives the
   free disks, the disks that may hold a DB or WAL, and whether the SSH account
   may run `pveceph osd create` there. One read per node, nothing periodic.
*/

export type DiskRead =
  | { state: 'loading' }
  | { state: 'ready'; disks: FreeDisk[]; journal: FreeDisk[]; ssh: SshVerdict }
  | { state: 'error'; error: string }

/** One node's read. Never throws. */
export async function readNodeDisks(connId: string, node: string): Promise<DiskRead> {
  try {
    const res = await fetch(cephDisksUrl(connId, node))
    const json = await res.json().catch(() => ({}))
    if (!res.ok) return { state: 'error', error: json?.error || `HTTP ${res.status}` }
    return { state: 'ready', disks: json?.data?.disks ?? [], journal: json?.data?.journalDisks ?? [], ssh: json?.data?.ssh ?? 'unreachable' }
  } catch (e: any) {
    return { state: 'error', error: e?.message || 'Network error' }
  }
}

/** DB and WAL candidates: a free disk, or one already holding the DB or WAL of other OSDs. */
export function sideDisksOf(read: DiskRead): FreeDisk[] {
  if (read.state !== 'ready') return []
  return [...read.disks, ...read.journal.filter(j => !read.disks.some(d => d.devpath === j.devpath))]
}

/** The reads of several nodes, while `active`; a node not answered yet reads 'loading'. */
export function useNodesDisks(connId: string, nodes: string[], active: boolean): Record<string, DiskRead> {
  // Keyed by cluster and nodes: the reads of another set are no answer for this one (no reset inside the effect).
  const key = JSON.stringify([connId, nodes])
  const [reads, setReads] = useState<{ key: string; reads: Record<string, DiskRead> } | null>(null)
  useEffect(() => {
    if (!active) return
    const [conn, list] = JSON.parse(key) as [string, string[]]
    let live = true
    for (const n of list) {
      void readNodeDisks(conn, n).then(read => {
        if (live) setReads(s => ({ key, reads: { ...(s?.key === key ? s.reads : {}), [n]: read } }))
      })
    }
    return () => { live = false }
  }, [key, active])
  const got = reads?.key === key ? reads.reads : {}
  return Object.fromEntries(nodes.map(n => [n, got[n] ?? { state: 'loading' }]))
}
