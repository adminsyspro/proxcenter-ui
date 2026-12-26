// Install and upgrade of a catalog chart (server only). The browser sends the
// whole values.yaml of its editor; what Helm is told is the delta against the
// chart's defaults, with the masks of an upgrade put back to the real values
// here and only at their own path. Neither the values, nor the delta, nor a
// real value ever reach the audit log, a log line or the answer: the route
// writes its own audit row on every outcome, so the withAudit safety net
// (which would keep the request body) never writes one.

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { audit } from '@/lib/audit'
import { declaresBodyOver } from '@/lib/http/requestBodyLimit'
import { getHelmReleaseCurrent } from '@/lib/k8s/server/helm'
import { BRICK_NAMESPACE } from '@/lib/k8s/infra/bricks'
import { actorName } from '@/lib/k8s/infra/actor'
import { helmWriteAs, requireHelmCluster, releaseTarget, readFailure } from './routeAccess'
import { inspectChart } from './catalog'
import { catalogFailure, invalidRequest, isCatalogName, isChartVersion } from './catalogInput'
import { valuesDelta, type Path } from './overrides'
import { restoreMasks, formatPath } from './restoreMasks'
import { redactValues, maskOccurrences, maskValue } from './redact'
import { getReleaseSource, setReleaseSource, type ChartSource } from './sourceRepo'
import { sourceOfChart } from './sourceMatch'
import { startReleaseInstall, startReleaseUpgrade } from './actions'
import type { Impersonation } from '../relay/actAs'

export type ReleaseWriteMode = 'install' | 'upgrade'

/** Largest body the install and upgrade routes read. */
export const MAX_RELEASE_BODY_BYTES = 2 * 1024 * 1024
/** Largest values the orchestrator takes (its maxValuesBytes): the JSON sent, delta with the real values put back. */
export const MAX_VALUES_BYTES = 1024 * 1024
const DIGEST = /^[A-Za-z0-9:._+-]{1,200}$/
/** A mask anywhere in a string, also once YAML read an unquoted one as a list. */
const LEFT_MASK = /redacted:[0-9a-f]{8}/i

/** What the audit row may say: names, never values. */
interface Facts { clusterName?: string; namespace?: string; release?: string; chart?: string; version?: string; actingAs?: string }
interface Outcome { response: Response; code?: string; operationId?: string }

const fail = (status: number, code: string, extra: Record<string, unknown> = {}): Outcome =>
  ({ response: NextResponse.json({ error: code, ...extra }, { status }), code })

/** A namespace the infrastructure bricks (Proxmox CSI, MetalLB) live in: ProxCenter manages those releases. */
export function isBrickNamespace(namespace: string): boolean {
  return Object.values(BRICK_NAMESPACE).includes(namespace)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** The path of the first key or string still holding a mask, or null. */
export function findLeftMask(value: unknown, path: Path = []): string | null {
  if (typeof value === 'string') return LEFT_MASK.test(value) ? formatPath(path) : null
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = findLeftMask(value[i], [...path, i])
      if (found !== null) return found
    }
    return null
  }
  if (!isPlainObject(value)) return null
  for (const k of Object.keys(value)) {
    if (LEFT_MASK.test(k)) return formatPath([...path, k])
    const found = findLeftMask(value[k], [...path, k])
    if (found !== null) return found
  }
  return null
}

async function readBody(req: Request): Promise<{ ok: true; body: any } | { ok: false; outcome: Outcome }> {
  if (declaresBodyOver(req.headers, MAX_RELEASE_BODY_BYTES)) return { ok: false, outcome: fail(413, 'body_too_large') }
  const text = await req.text().catch(() => null)
  if (text === null) return { ok: false, outcome: fail(400, 'invalid_request') }
  if (Buffer.byteLength(text) > MAX_RELEASE_BODY_BYTES) return { ok: false, outcome: fail(413, 'body_too_large') }
  try {
    return { ok: true, body: JSON.parse(text) }
  } catch {
    return { ok: false, outcome: fail(400, 'invalid_request') }
  }
}

interface Target { id: string; namespace?: string; name?: string }

type Access = Extract<Awaited<ReturnType<typeof requireHelmCluster>>, { ok: true }>
type ChartRequest = { source: ChartSource; version: string; digest: string; values: string }
type Values = Record<string, unknown>
type ReleaseStart = Parameters<typeof startReleaseInstall>[2]

const isOutcome = (v: object): v is Outcome => 'response' in v

/** The chart, version, digest and values of a request body, or the refusal. */
function parseChartRequest(body: any, facts: Facts): ChartRequest | Outcome {
  const s = body?.source
  if (s?.type !== 'artifacthub' || !isCatalogName(s.repo) || !isCatalogName(s.chart)) return { response: invalidRequest(), code: 'invalid_request' }
  const source: ChartSource = { type: 'artifacthub', repo: s.repo, chart: s.chart }
  facts.chart = `${source.repo}/${source.chart}`
  if (!isChartVersion(body.version) || typeof body.digest !== 'string' || !DIGEST.test(body.digest) || typeof body.values !== 'string') {
    return { response: invalidRequest(), code: 'invalid_request' }
  }
  facts.version = body.version
  return { source, version: body.version, digest: body.digest, values: body.values }
}

/** What an upgrade starts from: the release's real values and the name of its chart. */
async function readUpgradeState(access: Access, clusterId: string, namespace: string, release: string, source: ChartSource): Promise<{ real: Values; currentChart: string } | Outcome> {
  // The real values of the release: read here, never answered nor logged.
  const current = await getHelmReleaseCurrent(access.input, namespace, release)
  if (!current.ok || !current.value) return { response: readFailure(current.errorCode), code: current.errorCode ?? 'unreachable' }
  // An upgrade keeps the chart of the release: the masks are put back to the
  // real values, which another chart could show. Checked against the recorded
  // source here (a record of another chart than the release runs no longer
  // counts, as for the source route), against the chart's own name once
  // inspected.
  const recorded = sourceOfChart(await getReleaseSource(access.tenantId, clusterId, namespace, release), current.value.chartName)
  if (recorded && (recorded.type !== source.type || recorded.repo !== source.repo || recorded.chart !== source.chart)) return fail(409, 'chart_mismatch')
  return { real: current.value.config, currentChart: current.value.chartName }
}

/** The values to send: the edit reduced to a delta, the masks put back to the real values. */
function valuesToSend(defaults: string, edited: string, real: Values): string | Outcome {
  const delta = valuesDelta(defaults, edited)
  if (!delta.ok) return fail(400, 'invalid_values')
  const restored = restoreMasks(delta.delta, real)
  if ('path' in restored) return fail(400, 'mask_misplaced', { path: restored.path })
  const left = findLeftMask(restored.values)
  if (left !== null) return fail(400, 'mask_misplaced', { path: left })
  const sent = JSON.stringify(restored.values)
  return Buffer.byteLength(sent) > MAX_VALUES_BYTES ? fail(400, 'invalid_values') : sent
}

/** An upgrade names its release in the path, an install in the body: the target is checked and put in the audit facts. */
function setTarget(namespace: string | undefined, release: string | undefined, facts: Facts): Outcome | null {
  const t = releaseTarget(namespace as string, release as string)
  if (!t.ok) return { response: t.response, code: 'invalid_release' }
  facts.namespace = namespace
  facts.release = release
  return null
}

/** Starts the operation; once it runs, the chart source is recorded for the next upgrade. */
async function startOperation(mode: ReleaseWriteMode, access: Access, clusterId: string, req: ReleaseStart, real: Values, as?: Impersonation): Promise<Outcome> {
  const start = mode === 'install' ? startReleaseInstall : startReleaseUpgrade
  const r = await start(clusterId, access.credential, req, as)
  if (!r.ok) {
    // Helm and Kubernetes quote values in their errors: the release's secrets are masked out.
    const secrets = new Set<string>()
    redactValues(real, secrets)
    return fail(r.status, r.code, { message: maskOccurrences(r.error, secrets) ?? maskValue(r.error) })
  }
  try {
    await setReleaseSource(access.tenantId, clusterId, req.namespace, req.release, req.source, await actorName())
  } catch {
    // The operation is started: a source not recorded only costs the upgrade shortcut.
    console.error('[helm] the chart source of a release could not be recorded')
  }
  return { response: NextResponse.json(r.value, { status: 202 }), operationId: r.value.id }
}

/** The chart inspected (its digest is the one the user saw; an upgrade keeps the chart's name), then the values to send. */
async function prepareValues(req: ChartRequest, real: Values, currentChart: string | null, signal: AbortSignal): Promise<string | Outcome> {
  const info = await inspectChart(req.source, req.version, signal)
  if ('code' in info) return { response: catalogFailure(info), code: info.code }
  if (info.value.digest !== req.digest) return fail(409, 'digest_mismatch')
  if (currentChart !== null && info.value.name !== currentChart) return fail(409, 'chart_mismatch')
  return valuesToSend(info.value.values ?? '', req.values, real)
}

async function run(req: Request, mode: ReleaseWriteMode, target: Target, facts: Facts): Promise<Outcome> {
  const refusedPath = mode === 'upgrade' ? setTarget(target.namespace ?? '', target.name ?? '', facts) : null
  if (refusedPath) return refusedPath
  // A project member too: helmWriteAs then keeps it to its namespaces, acting as itself.
  const access = await requireHelmCluster(target.id, PERMISSIONS.K8S_MANAGE, { projects: true })
  if (!access.ok) return { response: access.response }
  facts.clusterName = access.clusterName

  const read = await readBody(req)
  if ('outcome' in read) return read.outcome
  const body = read.body
  const request = parseChartRequest(body, facts)
  if (isOutcome(request)) return request

  if (mode === 'install') {
    const refused = setTarget(body.namespace, body.release, facts)
    if (refused) return refused
  }
  const namespace = facts.namespace as string
  const release = facts.release as string
  if (isBrickNamespace(namespace)) return fail(409, 'managed_by_infra')
  const actor = await helmWriteAs(access, namespace)
  if (!actor.ok) return { response: actor.response, code: 'forbidden' }
  facts.actingAs = actor.as?.user

  let real: Values = {}
  let currentChart = ''
  if (mode === 'upgrade') {
    const state = await readUpgradeState(access, target.id, namespace, release, request.source)
    if (isOutcome(state)) return state
    real = state.real
    currentChart = state.currentChart
  }

  // A request dropped before the operation starts aborts the inspection, which frees its slot.
  const sent = await prepareValues(request, real, mode === 'upgrade' ? currentChart : null, req.signal)
  if (typeof sent !== 'string') return sent

  const { source, version, digest } = request
  return startOperation(mode, access, target.id, { source, version, digest, namespace, release, values: sent }, real, actor.as)
}

/** The audit details: the names the operation touched, then its id or why it failed. */
function auditDetails(mode: ReleaseWriteMode, facts: Facts, out: Outcome): Record<string, unknown> {
  const ok = out.response.status === 202
  const named: [string, string | undefined][] = [
    ['cluster', facts.clusterName], ['namespace', facts.namespace], ['release', facts.release], ['actingAs', facts.actingAs],
  ]
  const chart: [string, string | undefined][] = [['chart', facts.chart], ['version', facts.version]]
  const present = (pairs: [string, string | undefined][]) => Object.fromEntries(pairs.filter(([, v]) => v))
  return {
    ...present(named),
    operation: mode,
    ...present(chart),
    ...(ok ? { operationId: out.operationId } : { error: out.code ?? `http_${out.response.status}` }),
  }
}

/** POST install (mode install, target from the body) or upgrade (target from the path); audited on every outcome. */
export async function handleReleaseWrite(req: Request, mode: ReleaseWriteMode, target: Target): Promise<Response> {
  const facts: Facts = {}
  let out: Outcome
  try {
    out = await run(req, mode, target, facts)
  } catch {
    // Nothing of the error: it may come from a step that held the values.
    console.error(`[helm] release ${mode} failed unexpectedly`)
    out = fail(500, 'internal_error')
  }
  const status = out.response.status
  // No actor behind a 401: nothing to audit (withAudit skips it too).
  if (status !== 401) {
    const ok = status === 202
    const known = facts.namespace && facts.release
    await audit({
      action: mode === 'install' ? 'create' : 'update',
      category: 'k8s',
      resourceType: 'kubernetesHelmRelease',
      resourceId: known ? `${target.id}/${facts.namespace}/${facts.release}` : target.id,
      ...(facts.release ? { resourceName: facts.release } : {}),
      status: ok ? 'success' : 'failure',
      details: auditDetails(mode, facts, out),
    })
  }
  return out.response
}
