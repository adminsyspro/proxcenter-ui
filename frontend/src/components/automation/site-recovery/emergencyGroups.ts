import type { GuestType, RecoveryPlan, RecoveryPlanGuestState } from '@/lib/orchestrator/site-recovery.types'

export interface DRReadyVM {
  vmId: number
  vmName: string
  guestType?: GuestType
  targetVmId: number
  sourceCluster: string
  targetCluster: string
  jobId: string
  jobStatus: string
  lastSync: string | null
  rpoTarget: number
  planId?: string
  planName?: string
  planStatus?: string
  planActiveTest?: boolean
  tier?: number
  bootOrder?: number
  /** The guest's own DR state inside its plan (ui#943); null while it replicates. */
  guestState?: RecoveryPlanGuestState | null
  /** How many OTHER guests of the plan keep replicating while this one is on the DR site. */
  siblingCount?: number
}

/** One line of the Emergency DR table: a recovery plan, or the guests no plan holds. */
export interface DRGroup {
  key: string
  /** null for the standalone guests. */
  plan: RecoveryPlan | null
  vms: DRReadyVM[]
  attention: boolean
  /** SEVERITY_MOVED, SEVERITY_FAILED, SEVERITY_LATE, or 0 when healthy. */
  severity: number
  replicasStarted: number
  /** The oldest last sync of the group; null when one guest has never synced, or there is no guest. */
  oldestSync: string | null
  /** Seconds. */
  shortestRpo: number
}

export const STANDALONE_KEY = 'standalone'

// What a group needs from the operator, worst first: guests away from their
// replication (failed over, on their way in or out, or a plan run going on),
// then a failure (a job in error, a plan neither ready nor failed over), then
// a sync older than its RPO. 0 is a healthy group.
export const SEVERITY_MOVED = 3
export const SEVERITY_FAILED = 2
export const SEVERITY_LATE = 1

const MOVED_PLAN_STATUSES = new Set(['failed_over', 'partially_failed_over', 'executing', 'failing_back'])
const MOVED_GUEST_STATUSES = new Set(['failed_over', 'failing_over', 'failing_back', 'replica_started'])
const FAILED_JOB_STATUSES = new Set(['error', 'partial', 'no_match'])

/** PVE reports a paused guest as running too: both mean the replica is up. */
export const isStarted = (state?: string) => state === 'running' || state === 'paused'

const isLate = (vm: DRReadyVM, now: number) =>
  !!vm.lastSync && now - Date.parse(vm.lastSync) > vm.rpoTarget * 1000

export function severityOf(plan: RecoveryPlan | null, vms: DRReadyVM[], now: number): number {
  const status = plan?.status as string | undefined

  if ((status && MOVED_PLAN_STATUSES.has(status)) || vms.some(vm => !!vm.guestState || MOVED_GUEST_STATUSES.has(vm.jobStatus))) {
    return SEVERITY_MOVED
  }
  if ((status && status !== 'ready') || vms.some(vm => FAILED_JOB_STATUSES.has(vm.jobStatus))) return SEVERITY_FAILED
  if (vms.some(vm => isLate(vm, now))) return SEVERITY_LATE

  return 0
}

export function needsAttention(plan: RecoveryPlan | null, vms: DRReadyVM[], now: number): boolean {
  return severityOf(plan, vms, now) > 0
}

function oldestSyncOf(vms: DRReadyVM[]): string | null {
  if (vms.length === 0 || vms.some(vm => !vm.lastSync)) return null

  return vms.reduce((oldest, vm) => (Date.parse(vm.lastSync!) < Date.parse(oldest) ? vm.lastSync! : oldest), vms[0].lastSync!)
}

function groupOf(key: string, plan: RecoveryPlan | null, vms: DRReadyVM[], replicaState: (vm: DRReadyVM) => string | undefined, now: number): DRGroup {
  const severity = severityOf(plan, vms, now)

  return {
    key,
    plan,
    vms,
    attention: severity > 0,
    severity,
    replicasStarted: vms.filter(vm => isStarted(replicaState(vm))).length,
    oldestSync: oldestSyncOf(vms),
    shortestRpo: vms.length ? Math.min(...vms.map(vm => vm.rpoTarget)) : 0,
  }
}

/** The plans worst first (see severityOf), then by name; the standalone guests last. */
export function buildGroups(
  planGroups: Record<string, { plan: RecoveryPlan; vms: DRReadyVM[] }>,
  standalone: DRReadyVM[],
  replicaState: (vm: DRReadyVM) => string | undefined,
  now: number,
): DRGroup[] {
  const plans = Object.entries(planGroups)
    .map(([key, { plan, vms }]) => groupOf(key, plan, vms, replicaState, now))
    .sort((a, b) => b.severity - a.severity || a.plan!.name.localeCompare(b.plan!.name))

  return standalone.length ? [...plans, groupOf(STANDALONE_KEY, null, standalone, replicaState, now)] : plans
}

/** What the table opens on load: what needs attention, or the only group on screen. */
export function defaultOpen(groups: DRGroup[]): Set<string> {
  if (groups.length === 1) return new Set([groups[0].key])

  return new Set(groups.filter(g => g.attention).map(g => g.key))
}
