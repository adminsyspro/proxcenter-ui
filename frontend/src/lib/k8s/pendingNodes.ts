// Workers being added to a deployed cluster, between the moment the change
// starts and the moment Kubernetes lists them ready: a minute or two for the
// VM, then cloud-init and the join. The Nodes table shows them at once, as
// rows waiting for them.

import type { ResourceListItem } from './types'

/** A node expected in the cluster: its name and its address. */
export interface ExpectedNode {
  name: string
  ip: string
}

/** The expected nodes the cluster does not list yet, or lists not ready. */
export function nodesWaiting(expected: ExpectedNode[], nodes: { name: string; summary?: { ready?: string } }[]): ExpectedNode[] {
  const ready = new Set(nodes.filter(n => n.summary?.ready === 'True').map(n => n.name))
  return expected.filter(n => !ready.has(n.name))
}

/**
 * A waiting row for each pending node the table does not list yet; once
 * Kubernetes lists the node, its own row takes over.
 */
export function pendingRows(pending: ExpectedNode[], listed: { name: string }[]): ResourceListItem[] {
  const names = new Set(listed.map(n => n.name))
  return pending
    .filter(n => !names.has(n.name))
    .map(n => ({
      kind: 'Node',
      name: n.name,
      uid: `pending:${n.name}`,
      createdAt: '',
      pending: true,
      summary: { ready: '', roles: 'worker', internalIP: n.ip, pods: '', version: '', cpuSize: '', memSize: '', cpuPct: '', memPct: '' },
    }))
}
