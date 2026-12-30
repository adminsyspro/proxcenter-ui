import { nanoid } from 'nanoid'
import { prisma } from '@/lib/db/prisma'
import { computeScore, type HardeningScore } from '@/lib/compliance/hardening'
import { applyRiskAcceptances, type AcceptanceInput, type RiskAcceptance } from '@/lib/compliance/riskAcceptance'
import { K8S_FRAMEWORKS, findFramework, getK8sCrosswalk } from '@/lib/compliance/frameworks'
import { assessFramework, type FrameworkAssessment } from '@/lib/compliance/frameworkAssessment'
import type { BuildKubeClientInput } from '../server/client'
import type { K8sErrorCode } from '../server/errors'
import { collectClusterInventory } from '../server/auditCollect'
import { NODE_PROBE_SETTING_KEY } from '../server/nodeProbe'
import { getSetting } from '@/lib/db/settings'
import { runK8sAudit, K8S_CHECK_IDS, type K8sAuditCheck } from './checks'
import { CHECK_REFERENCES, type CheckReference } from './references'

// The audit of one cluster: collected on demand, kept 5 minutes per tenant
// and cluster (a refresh rereads, not more than once every 30 s), the risk
// acceptances applied on every read so an acceptance shows at once.

export const AUDIT_TTL_MS = 5 * 60_000
export const REFRESH_FLOOR_MS = 30_000
const MAX_CACHED = 50

export interface Cached { checks: K8sAuditCheck[]; truncated: string[]; collectedAt: number }
type Store = { entries: Map<string, Cached>; inFlight: Map<string, Promise<Cached | { errorCode: K8sErrorCode }>>; generation: number }
const g = globalThis as typeof globalThis & { __pxcK8sAudit?: Store }
const store: Store = (g.__pxcK8sAudit ??= { entries: new Map(), inFlight: new Map(), generation: 0 })
store.generation ??= 0

export function clearAuditCache(): void {
  store.entries.clear()
  store.inFlight.clear()
  // A collection running now was judged with what the clear invalidates: it must not be cached.
  store.generation += 1
}

/** Whether the provider allowed the active NodeRestriction test (off by default, off when unreadable). */
async function activeProbeAllowed(): Promise<boolean> {
  return (await getSetting<boolean>(NODE_PROBE_SETTING_KEY).catch(() => null)) === true
}

async function collect(key: string, input: BuildKubeClientInput, now: number): Promise<Cached | { errorCode: K8sErrorCode }> {
  const generation = store.generation
  const r = await collectClusterInventory(input, { activeProbe: await activeProbeAllowed() })
  if (!r.ok || !r.value) return { errorCode: r.errorCode ?? 'unreachable' }
  const entry = { checks: runK8sAudit(r.value), truncated: r.value.truncated, collectedAt: now }
  if (generation !== store.generation) return entry
  if (store.entries.size >= MAX_CACHED) {
    const oldest = store.entries.keys().next().value
    if (oldest !== undefined) store.entries.delete(oldest)
  }
  store.entries.set(key, entry)
  return entry
}

/** The cluster's checks, from the cache when fresh enough. */
export async function auditCluster(tenantId: string, input: BuildKubeClientInput, refresh = false, now = Date.now()): Promise<Cached | { errorCode: K8sErrorCode }> {
  const key = `${tenantId}/${input.clusterId}/${input.credentialVersion}`
  const hit = store.entries.get(key)
  const age = hit ? now - hit.collectedAt : Infinity
  if (hit && age < AUDIT_TTL_MS && (!refresh || age < REFRESH_FLOOR_MS)) return hit
  const running = store.inFlight.get(key)
  if (running !== undefined) return running
  const p = collect(key, input, now).finally(() => store.inFlight.delete(key))
  store.inFlight.set(key, p)
  return p
}

export interface FrameworkSummary {
  id: string
  name: string
  satisfied: number
  partial: number
  failed: number
  /** Controls of the framework the Kubernetes checks map to. */
  assessed: number
}

/** Where a check comes from and the framework controls it bears on. */
export interface CheckRefs extends CheckReference {
  controls: { frameworkId: string; framework: string; ids: string[] }[]
}

let refsCache: Record<string, CheckRefs> | null = null

/** Built once: the crosswalk does not change while the server runs. */
export function checkRefs(): Record<string, CheckRefs> {
  if (refsCache) return refsCache
  const out: Record<string, CheckRefs> = {}
  const walks = K8S_FRAMEWORKS.map(def => ({ def, walk: getK8sCrosswalk(def.id) }))
  for (const id of K8S_CHECK_IDS) {
    out[id] = {
      ...CHECK_REFERENCES[id],
      controls: walks.map(({ def, walk }) => ({ frameworkId: def.id, framework: def.name, ids: walk[id]?.controlIds ?? [] })).filter(c => c.ids.length),
    }
  }
  refsCache = out
  return out
}

export interface ClusterAuditView {
  checks: K8sAuditCheck[]
  refs: Record<string, CheckRefs>
  summary: HardeningScore
  frameworks: FrameworkSummary[]
  truncated: string[]
  collectedAt: string
}

/** The checks with the cluster's acceptances applied, scored and set against each framework. */
export function auditView(entry: Cached, acceptances: RiskAcceptance[], now = new Date()): ClusterAuditView {
  const checks = applyRiskAcceptances(entry.checks, acceptances, now)
  const frameworks = K8S_FRAMEWORKS.map(def => {
    const a = assessFramework(checks, def, getK8sCrosswalk(def.id))
    return { id: def.id, name: def.name, satisfied: a.satisfied, partial: a.partial, failed: a.failed, assessed: a.assessedControls }
  })
  return { checks, refs: checkRefs(), summary: computeScore(checks), frameworks, truncated: entry.truncated, collectedAt: new Date(entry.collectedAt).toISOString() }
}

/** Each framework a cluster is assessed against, in full: the Frameworks tab's cards. */
export function frameworkAssessments(entry: Cached, acceptances: RiskAcceptance[], now = new Date()): FrameworkAssessment[] {
  const checks = applyRiskAcceptances(entry.checks, acceptances, now)
  return K8S_FRAMEWORKS.map(def => assessFramework(checks, def, getK8sCrosswalk(def.id)))
}

/** One framework's assessment of a cluster, for its PDF report; null for an unknown framework. */
export function frameworkAssessment(entry: Cached, acceptances: RiskAcceptance[], frameworkId: string, label: (check: K8sAuditCheck) => { name: string; details?: string }, now = new Date()) {
  const def = findFramework(frameworkId)
  if (!def) return null
  const checks = applyRiskAcceptances(entry.checks, acceptances, now).map(c => ({ ...c, ...label(c) }))
  return { def, assessment: assessFramework(checks, def, getK8sCrosswalk(def.id)) }
}

function toAcceptance(row: { checkId: string; justification: string; acceptedBy: string; acceptedAt: Date; expiresAt: Date | null }): RiskAcceptance {
  return { checkId: row.checkId, justification: row.justification, acceptedBy: row.acceptedBy, acceptedAt: row.acceptedAt, expiresAt: row.expiresAt }
}

export async function listClusterAcceptances(tenantId: string, clusterId: string): Promise<RiskAcceptance[]> {
  const rows = await prisma.kubernetesRiskAcceptance.findMany({ where: { tenantId, clusterId }, orderBy: { acceptedAt: 'desc' } })
  return rows.map(toAcceptance)
}

export async function acceptClusterRisk(tenantId: string, clusterId: string, input: AcceptanceInput, acceptedBy: string, now: Date = new Date()): Promise<RiskAcceptance> {
  const data = { justification: input.justification, acceptedBy, acceptedAt: now, expiresAt: input.expiresAt }
  const row = await prisma.kubernetesRiskAcceptance.upsert({
    where: { tenantId_clusterId_checkId: { tenantId, clusterId, checkId: input.checkId } },
    update: data,
    create: { id: nanoid(), tenantId, clusterId, checkId: input.checkId, ...data },
  })
  return toAcceptance(row)
}

export async function revokeClusterRisk(tenantId: string, clusterId: string, checkId: string): Promise<boolean> {
  const { count } = await prisma.kubernetesRiskAcceptance.deleteMany({ where: { tenantId, clusterId, checkId } })
  return count > 0
}
