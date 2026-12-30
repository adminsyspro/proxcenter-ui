// The PromQL behind the metrics tab: a period cut into about 240 points, a
// window covering every sample of a step (so short peaks survive at 24h and
// 7d), the cAdvisor series of containers, and the pods of a workload found
// through the objects that own them. Pure: every name is checked before it
// reaches a query.

export type Period = '1h' | '6h' | '24h' | '7d'
export const PERIODS: Period[] = ['1h', '6h', '24h', '7d']
const SECONDS: Record<Period, number> = { '1h': 3600, '6h': 6 * 3600, '24h': 86400, '7d': 7 * 86400 }
const POINTS = 240
const MIN_STEP = 15
const MIN_WINDOW = 300

export interface Range { start: number; end: number; step: number; window: number }

export function isPeriod(v: unknown): v is Period {
  return typeof v === 'string' && (PERIODS as string[]).includes(v)
}

/**
 * Start and end in seconds, a step of about 240 points, and a rate window of
 * at least 5 minutes covering a whole step. The end falls on a whole step, so
 * requests a few seconds apart ask the same range and share the cached answer.
 */
export function rangeOf(period: Period, now = Date.now()): Range {
  const span = SECONDS[period]
  const step = Math.max(MIN_STEP, Math.ceil(span / POINTS))
  const end = Math.floor(now / 1000 / step) * step
  return { start: end - span, end, step, window: Math.max(step, MIN_WINDOW) }
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const DNS_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/

/** A Kubernetes object name, refused when it could carry anything into a query. */
export function checkName(v: string, label = false): string {
  // Length first: a name never exceeds 253 characters, and the pattern then runs on a short string.
  if (v.length > (label ? 63 : 253) || !(label ? DNS_LABEL : DNS_NAME).test(v)) throw new Error(`invalid name: ${v.slice(0, 40)}`)
  return v
}

const CONTAINERS = 'container!="",container!="POD"'

/** The containers of one pod, the pause container left out. */
export function podSelector(namespace: string, pod: string): string {
  return `namespace="${checkName(namespace, true)}",pod="${checkName(pod)}",${CONTAINERS}`
}

/** The containers of the pods whose name matches a regex. */
export function podsSelector(namespace: string, podRegex: string): string {
  return `namespace="${checkName(namespace, true)}",pod=~"${podRegex}",${CONTAINERS}`
}

/** The configured matchers (`cluster="prod"`) added to a selector. */
export function withMatchers(selector: string, matchers?: string): string {
  return matchers ? `${selector},${matchers}` : selector
}

/**
 * A checked name as a literal in a regex: only `.` is special among
 * `[a-z0-9.-]`, written `[.]` because PromQL's string lexer refuses `\.`.
 */
const literal = (s: string) => s.replaceAll('.', '[.]')

/** Kubernetes cuts a generated name's prefix (`<owner>-`) to 58 characters before the 5 random ones. */
const MAX_PREFIX = 58
const prefixOf = (owner: string) => literal(`${owner}-`.slice(0, MAX_PREFIX))

/** The random suffix Kubernetes gives a pod: five characters of its safe alphabet. */
const SUFFIX = '[bcdfghjklmnpqrstvwxz2456789]{5}'

export type WorkloadKind = 'deployment' | 'statefulset' | 'daemonset' | 'job' | 'cronjob'

/**
 * The pods of a workload, past ones included: a Deployment's through its
 * ReplicaSets, a CronJob's through its Jobs (`owned`, real names); the others
 * through their own name. An indexed Job's pods carry their index
 * (`<job>-<index>-`); a plain Job's do not, so a CronJob's Jobs of the same
 * stem are not taken. Null when a Deployment or a CronJob owns nothing.
 */
export function workloadPodRegex(kind: WorkloadKind, name: string, owned: string[], opts: { indexed?: boolean } = {}): string | null {
  checkName(name)
  const own = owned.map(n => prefixOf(checkName(n)))
  switch (kind) {
    case 'deployment':
    case 'cronjob':
      return own.length ? `(${own.join('|')})${SUFFIX}` : null
    case 'statefulset':
      return `${literal(name)}-[0-9]+`
    case 'daemonset':
      return `${prefixOf(name)}${SUFFIX}`
    case 'job':
      return opts.indexed ? `${prefixOf(name)}[0-9-]*${SUFFIX}` : `${prefixOf(name)}${SUFFIX}`
  }
}

const CPU = 'container_cpu_usage_seconds_total'
const MEM = 'container_memory_working_set_bytes'
const cpuRate = (sel: string, w: number) => `rate(${CPU}{${sel}}[${w}s])`
const memPeak = (sel: string, w: number) => `max_over_time(${MEM}{${sel}}[${w}s])`

export const cpuByContainer = (sel: string, w: number) => `sum by (container) (${cpuRate(sel, w)})`
export const memByContainer = (sel: string, w: number) => `sum by (container) (${memPeak(sel, w)})`
export const cpuByPod = (sel: string, w: number) => `sum by (pod) (${cpuRate(sel, w)})`
export const memByPod = (sel: string, w: number) => `sum by (pod) (${memPeak(sel, w)})`
export const cpuSum = (sel: string, w: number) => `sum(${cpuRate(sel, w)})`
export const memSum = (sel: string, w: number) => `sum(${memPeak(sel, w)})`

/**
 * Every container instance seen over the period, its value its start time: a
 * restart makes a new series (new cgroup id), so `changes()` on one series
 * never sees it. Instances shorter than the scrape interval may be missed.
 */
export const starts = (sel: string, seconds: number) => `last_over_time(container_start_time_seconds{${sel}}[${seconds}s])`
/** An out-of-memory kill within the step (cAdvisor's counter, when the Prometheus has it). */
export const ooms = (sel: string, w: number) => `sum by (pod, container) (increase(container_oom_events_total{${sel}}[${w}s])) > 0`

/** The ten pods using the most CPU (5-minute rate) or memory, now. */
export function topPods(metric: 'cpu' | 'memory', matchers?: string): string {
  const sel = withMatchers(CONTAINERS, matchers)
  const inner = metric === 'cpu' ? `rate(${CPU}{${sel}}[5m])` : `${MEM}{${sel}}`
  return `topk(10, sum by (namespace, pod) (${inner}))`
}

/** Whether the Prometheus collects the containers' metrics. */
export const hasCadvisor = (matchers?: string) => (matchers ? `count(${CPU}{${matchers}})` : `count(${CPU})`)
