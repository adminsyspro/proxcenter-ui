// Trivy Operator writes one VulnerabilityReport per container of a workload
// (aquasecurity.github.io/v1alpha1), labelled with the workload and the
// container, holding the image, a summary by severity and every finding.
// Pure: no client, no I/O.

export const TRIVY_GROUP = 'aquasecurity.github.io'
export const VULN_PLURAL = 'vulnerabilityreports'

export const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'] as const
export type Severity = (typeof SEVERITIES)[number]

const LABEL_KIND = 'trivy-operator.resource.kind'
const LABEL_NAME = 'trivy-operator.resource.name'
const LABEL_CONTAINER = 'trivy-operator.container.name'

export interface SeverityCounts { critical: number; high: number; medium: number; low: number; unknown: number }

/** One report as the list shows it. Without `scannedAt` and counts, its content is still to be read. */
export interface VulnRow extends Partial<SeverityCounts> {
  namespace: string
  /** The report's own name, to open it. */
  name: string
  workloadKind: string
  workloadName: string
  /** The ReplicaSet scanned, when the workload shown is the Deployment owning it. */
  replicaSet?: string
  container: string
  image?: string
  scannedAt?: string
  pending?: boolean
}

export interface Vulnerability {
  id: string
  severity: Severity
  package: string
  installed: string
  fixed?: string
  title?: string
  link?: string
  score?: number
}

export interface VulnDetail extends VulnRow {
  digest?: string
  os?: string
  scanner?: string
  vulnerabilities: Vulnerability[]
}

type Obj = Record<string, any>
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** The identity of a report from its metadata alone (labels), or null when it is not Trivy's. */
export function rowFromMetadata(meta: Obj | undefined): VulnRow | null {
  const labels = meta?.labels ?? {}
  const namespace = str(meta?.namespace)
  const name = str(meta?.name)
  if (!namespace || !name) return null
  return {
    namespace,
    name,
    workloadKind: str(labels[LABEL_KIND]) ?? '',
    workloadName: str(labels[LABEL_NAME]) ?? '',
    container: str(labels[LABEL_CONTAINER]) ?? '',
  }
}

/** `registry/repository:tag`, Docker Hub's registry left out as `docker pull` does. */
export function imageOf(report: Obj | undefined): string | undefined {
  const repo = str(report?.artifact?.repository)
  if (!repo) return undefined
  const server = str(report?.registry?.server)
  const host = server && server !== 'index.docker.io' ? server + '/' : ''
  const tag = str(report?.artifact?.tag)
  return host + repo + (tag ? ':' + tag : '')
}

export function countsOf(report: Obj | undefined): SeverityCounts {
  const s = report?.summary ?? {}
  return { critical: count(s.criticalCount), high: count(s.highCount), medium: count(s.mediumCount), low: count(s.lowCount), unknown: count(s.unknownCount) }
}

/** A full report as a list row: its identity, image, counts and scan date. */
export function rowFromReport(obj: Obj): VulnRow | null {
  const base = rowFromMetadata(obj?.metadata)
  if (!base) return null
  const image = imageOf(obj.report)
  const scannedAt = str(obj.report?.updateTimestamp) ?? str(obj.metadata?.creationTimestamp)
  return { ...base, ...(image ? { image } : {}), ...countsOf(obj.report), ...(scannedAt ? { scannedAt } : {}) }
}

function severityOf(v: unknown): Severity {
  return (SEVERITIES as readonly string[]).includes(v as string) ? (v as Severity) : 'UNKNOWN'
}

/** CVSS score of a finding: the vendor's when given, else the first source's v3 score. */
function scoreOf(v: Obj): number | undefined {
  if (typeof v.score === 'number') return v.score
  for (const source of Object.values(v.cvss ?? {}) as Obj[]) if (typeof source?.V3Score === 'number') return source.V3Score
  return undefined
}

function vulnerabilityOf(v: Obj): Vulnerability | null {
  const id = str(v?.vulnerabilityID)
  if (!id) return null
  const out: Vulnerability = { id, severity: severityOf(v.severity), package: str(v.resource) ?? '', installed: str(v.installedVersion) ?? '' }
  const fixed = str(v.fixedVersion)
  const title = str(v.title)
  const link = str(v.primaryLink)
  const score = scoreOf(v)
  if (fixed) out.fixed = fixed
  if (title) out.title = title
  // Only web links are kept: the drawer renders it as an anchor.
  if (link && /^https?:\/\//.test(link)) out.link = link
  if (score !== undefined) out.score = score
  return out
}

const RANK: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 }

/** Every finding, most severe first, then highest score, then by id. */
export function detailFromReport(obj: Obj): VulnDetail | null {
  const row = rowFromReport(obj)
  if (!row) return null
  const report = obj.report ?? {}
  const list = Array.isArray(report.vulnerabilities) ? report.vulnerabilities : []
  const vulnerabilities = list.map(vulnerabilityOf).filter((v: Vulnerability | null): v is Vulnerability => v !== null)
  vulnerabilities.sort((a: Vulnerability, b: Vulnerability) => RANK[a.severity] - RANK[b.severity] || (b.score ?? -1) - (a.score ?? -1) || a.id.localeCompare(b.id) || a.package.localeCompare(b.package))
  const os = [str(report.os?.family), str(report.os?.name)].filter(Boolean).join(' ')
  const scanner = [str(report.scanner?.name), str(report.scanner?.version)].filter(Boolean).join(' ')
  const detail: VulnDetail = { ...row, vulnerabilities }
  if (str(report.artifact?.digest)) detail.digest = report.artifact.digest
  if (os) detail.os = os
  if (scanner) detail.scanner = scanner
  return detail
}

/** The rows sorted worst first: critical, then high, medium, low; unread ones last. */
export function sortRows(rows: VulnRow[]): VulnRow[] {
  const key = (r: VulnRow) => [r.critical ?? -1, r.high ?? -1, r.medium ?? -1, r.low ?? -1]
  return rows.sort((a, b) => {
    const ka = key(a)
    const kb = key(b)
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return kb[i] - ka[i]
    return a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name)
  })
}

/**
 * Trivy reports a Deployment's pods under their ReplicaSet (`shop-7d9f8c6b5`):
 * name the Deployment instead, the ReplicaSet kept aside. `owners` maps
 * `namespace/replicaset` to the owning Deployment's name.
 */
export function withDeployments(rows: VulnRow[], owners: Map<string, string>): VulnRow[] {
  return rows.map((r) => {
    if (r.workloadKind !== 'ReplicaSet') return r
    const deployment = owners.get(`${r.namespace}/${r.workloadName}`)
    return deployment ? { ...r, workloadKind: 'Deployment', workloadName: deployment, replicaSet: r.workloadName } : r
  })
}

/** `namespace/replicaset` to its Deployment, from ReplicaSet metadata. */
export function replicaSetOwners(items: Obj[]): Map<string, string> {
  const owners = new Map<string, string>()
  for (const i of items) {
    const meta = i?.metadata ?? i
    const owner = (Array.isArray(meta?.ownerReferences) ? meta.ownerReferences : []).find((o: Obj) => o?.kind === 'Deployment' && o?.controller)
    if (owner && str(meta?.namespace) && str(meta?.name) && str(owner.name)) owners.set(`${meta.namespace}/${meta.name}`, owner.name)
  }
  return owners
}

/** Counts added over the rows read so far. */
export function totals(rows: VulnRow[]): SeverityCounts {
  const t: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }
  for (const r of rows) for (const k of Object.keys(t) as (keyof SeverityCounts)[]) t[k] += r[k] ?? 0
  return t
}
