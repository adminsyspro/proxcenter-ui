import type { ProvisionLogLine, WorkerLayout } from '@/lib/k8s/provisionOrchestrator'

/** Where one node stands in an upgrade. */
export type UpgradeStep = 'waiting' | 'cordoning' | 'draining' | 'installing' | 'done' | 'skipped' | 'failed'

export interface UpgradeNodeProgress {
  name: string
  role: 'control-plane' | 'worker'
  step: UpgradeStep
  /** When the node reached its step; null while it waits. */
  at: string | null
}

export interface UpgradeProgress {
  from: string | null
  target: string | null
  startedAt: string
  /** When the upgrade ended (complete or failed); null while it runs. */
  endedAt: string | null
  /** Node by node, in the upgrade's order; empty for an upgrade with no per-node steps (Talos). */
  nodes: UpgradeNodeProgress[]
  /** The node being upgraded now, if any. */
  current: string | null
  /** The upgrade's own log lines, oldest first. */
  lines: ProvisionLogLine[]
}

// The orchestrator's upgrade log lines (internal/provisioning/upgrade.go and
// talos_upgrade.go of the backend). The steps are read from them: a change of
// wording there leaves only the journal.
const START = /^Upgrading from (\S+) to ([^\s,]+)/
const CORDONING = /^Cordoning (\S+)$/
const DRAINING = /^Draining (\S+)$/
const INSTALLING = /^Installing \S+ on (\S+)$/
const RUNS = /^(\S+) runs \S+$/
const ALREADY = /^(\S+) already runs \S+$/
const COMPLETE = /^Upgrade complete/

const ACTIVE: readonly UpgradeStep[] = ['cordoning', 'draining', 'installing']

/**
 * The last upgrade of a run, read from its log: when it started, each node's
 * step, the node being upgraded. null when the log holds no upgrade. failed
 * says the run ended on an error: the node then in progress is the one that
 * failed.
 */
export function readUpgrade(logs: ProvisionLogLine[], layout: WorkerLayout | null, failed: boolean): UpgradeProgress | null {
  // The orchestrator gives the most recent lines first.
  const sorted = logs.map((l, i) => ({ l, i })).sort((a, b) => a.l.createdAt.localeCompare(b.l.createdAt) || b.i - a.i).map(x => x.l)
  let start = -1
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (START.test(sorted[i].message)) { start = i; break }
  }
  if (start < 0) return null
  const lines = sorted.slice(start)
  const [, from, target] = START.exec(lines[0].message) ?? []
  const talos = lines[0].message.includes('talosctl')

  const nodes: UpgradeNodeProgress[] = talos ? [] : [
    ...(layout?.controlPlane ?? []).map(n => ({ name: n.name, role: 'control-plane' as const, step: 'waiting' as UpgradeStep, at: null })),
    ...(layout?.workers ?? []).map(n => ({ name: n.name, role: 'worker' as const, step: 'waiting' as UpgradeStep, at: null })),
  ]
  const set = (name: string, step: UpgradeStep, at: string, role: UpgradeNodeProgress['role']) => {
    const node = nodes.find(n => n.name === name)
    if (node) { node.step = step; node.at = at } else nodes.push({ name, role, step, at })
  }
  let endedAt: string | null = null
  if (!talos) {
    for (const { message, createdAt } of lines.slice(1)) {
      const m = message.trim()
      let r: RegExpExecArray | null
      if ((r = CORDONING.exec(m))) set(r[1], 'cordoning', createdAt, 'control-plane')
      else if ((r = DRAINING.exec(m))) set(r[1], 'draining', createdAt, 'worker')
      else if ((r = INSTALLING.exec(m))) set(r[1], 'installing', createdAt, nodes.find(n => n.name === r![1])?.role ?? 'worker')
      else if ((r = ALREADY.exec(m))) set(r[1], 'skipped', createdAt, nodes.find(n => n.name === r![1])?.role ?? 'worker')
      else if ((r = RUNS.exec(m))) set(r[1], 'done', createdAt, nodes.find(n => n.name === r![1])?.role ?? 'worker')
    }
  }
  const complete = lines.find(l => COMPLETE.test(l.message))
  if (complete) endedAt = complete.createdAt
  else if (failed) endedAt = lines[lines.length - 1].createdAt

  let current = nodes.find(n => ACTIVE.includes(n.step))?.name ?? null
  if (failed && current) {
    const node = nodes.find(n => n.name === current)!
    node.step = 'failed'
    current = null
  }
  if (endedAt) current = null
  return { from: from ?? null, target: target ?? null, startedAt: lines[0].createdAt, endedAt, nodes, current, lines }
}
