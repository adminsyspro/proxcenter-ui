// Measured power of the nodes of a cluster, read over SSH (ui#1607). See
// rapl.ts for what is measured and why.
//
// Load on the nodes: one SSH session per node, at most once a minute per node
// while someone looks at the Green IT figures, each running two greps of a
// handful of sysfs files one second apart. A node without RAPL (a VM, an ARM
// board) is asked again after an hour, a node that could not be reached after
// five minutes. At most NODE_CONCURRENCY sessions are open at once per cluster.

import { executeSSH } from '@/lib/ssh/exec'
import { resolveNodeSshEndpoint } from '@/lib/ssh/node-endpoint'

import { computeRaplPower, parseRaplSamples, RAPL_COMMAND, raplAbsenceReason, type RaplPower } from './rapl'

export type NodePower =
  | ({ available: true } & RaplPower)
  | { available: false; reason: 'ssh-unavailable' | 'no-rapl' | 'no-access' }

/** Two reads one second apart plus the session: generous, never on the critical path for long. */
const SSH_TIMEOUT_MS = 8_000

const TTL_MS = {
  measured: 60_000,
  'no-rapl': 3_600_000,
  'no-access': 3_600_000,
  'ssh-unavailable': 300_000,
} as const

const NODE_CONCURRENCY = 6

type Entry = { at: number; value: NodePower }

const cache = new Map<string, Entry>()

function ttlOf(value: NodePower): number {
  return 'reason' in value ? TTL_MS[value.reason] : TTL_MS.measured
}

function cached(key: string, now: number): NodePower | null {
  const entry = cache.get(key)

  if (!entry) return null
  if (now - entry.at < ttlOf(entry.value)) return entry.value
  cache.delete(key)

  return null
}

async function readOne(connection: { id: string }, node: string): Promise<NodePower> {
  try {
    const endpoint = await resolveNodeSshEndpoint(connection, node)
    // A sysfs read: still answers on a cluster outside the license (roadmap#58).
    const result = await executeSSH(connection.id, endpoint, RAPL_COMMAND, SSH_TIMEOUT_MS, { op: 'node.power', readOnly: true, asAccount: true })

    if (!result.success) return { available: false, reason: 'ssh-unavailable' }

    const samples = parseRaplSamples(result.output ?? '')
    const power = computeRaplPower(samples)

    return power ? { available: true, ...power } : { available: false, reason: raplAbsenceReason(samples) }
  } catch (e: any) {
    // The detail names hosts and ports: it stays in the server log (roadmap#99).
    console.warn('[green] node power read failed:', String(e?.message ?? e).replace(/[\r\n]/g, ' '))

    return { available: false, reason: 'ssh-unavailable' }
  }
}

/**
 * The measured power of each node, keyed by node name. Never throws: a node
 * that cannot be measured comes back with its reason, and the caller keeps
 * the estimate for it.
 */
export async function readNodesPower(connection: { id: string }, nodes: string[]): Promise<Map<string, NodePower>> {
  const out = new Map<string, NodePower>()
  const todo: string[] = []
  const now = Date.now()

  for (const node of nodes) {
    const hit = cached(`${connection.id}:${node}`, now)

    if (hit) out.set(node, hit)
    else todo.push(node)
  }

  let next = 0
  const worker = async () => {
    while (next < todo.length) {
      const node = todo[next++]
      const value = await readOne(connection, node)

      cache.set(`${connection.id}:${node}`, { at: Date.now(), value })
      out.set(node, value)
    }
  }

  await Promise.all(Array.from({ length: Math.min(NODE_CONCURRENCY, todo.length) }, worker))

  return out
}

/** Test seam: forget every reading. */
export function clearNodePowerCache(): void {
  cache.clear()
}
