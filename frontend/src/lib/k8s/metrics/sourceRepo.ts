// Where a cluster's metrics are read, one row per cluster of the tenant,
// dropped with the cluster. No row: the cluster's own Prometheus, found by its
// labels. The token of an external Prometheus is stored encrypted and never
// leaves the server: the view only says whether one is stored.
import { prisma } from '@/lib/db/prisma'
import { decryptSecret, encryptSecret } from '@/lib/crypto/secret'
import { httpsUrl } from '@/lib/k8s/registries/http'
import { tokenReusable } from './origin'

export type MetricsSourceMode = 'auto' | 'service' | 'external'

export interface MetricsSourceView {
  mode: MetricsSourceMode
  serviceNamespace?: string
  serviceName?: string
  servicePort?: number
  externalUrl?: string
  caDataPem?: string
  insecureSkipTlsVerify: boolean
  /** Label matchers added to every query (`cluster="prod"`), for a Prometheus shared by several clusters. */
  matchers?: string
  hasToken: boolean
  updatedBy?: string
  updatedAt?: string
}

/** The stored source with its token decrypted: server side only. */
export interface MetricsSourceRow extends Omit<MetricsSourceView, 'hasToken'> {
  token?: string
}

export interface MetricsSourceInput {
  mode: MetricsSourceMode
  serviceNamespace?: string
  serviceName?: string
  servicePort?: number
  externalUrl?: string
  /** A new token; absent or empty keeps the stored one, for the same origin and TLS settings only. */
  token?: string
  clearToken?: boolean
  caDataPem?: string
  insecureSkipTlsVerify?: boolean
  matchers?: string
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const MATCHER = String.raw`[a-zA-Z_][a-zA-Z0-9_]*(=|!=|=~|!~)"(?:[^"\\]|\\.)*"`
const MATCHERS = new RegExp(`^${MATCHER}(,${MATCHER})*$`)
const MAX_MATCHERS = 200
const MAX_CA = 16 * 1024

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

function validUrl(raw: string): boolean {
  try {
    httpsUrl(raw)
    return true
  } catch {
    return false
  }
}

/** A source body as the settings route receives it, checked field by field. */
export function validMetricsSourceInput(body: unknown): { ok: true; value: MetricsSourceInput; error?: undefined } | { ok: false; error: string; value?: undefined } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const mode = b.mode
  if (mode !== 'auto' && mode !== 'service' && mode !== 'external') return { ok: false, error: 'invalid_mode' }
  const matchers = str(b.matchers)
  if (matchers && (matchers.length > MAX_MATCHERS || !MATCHERS.test(matchers))) return { ok: false, error: 'invalid_matchers' }
  const value: MetricsSourceInput = { mode, ...(matchers ? { matchers } : {}) }
  if (mode === 'service') {
    const ns = str(b.serviceNamespace)
    const name = str(b.serviceName)
    const port = b.servicePort
    if (!DNS_LABEL.test(ns) || !DNS_LABEL.test(name)) return { ok: false, error: 'invalid_service' }
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return { ok: false, error: 'invalid_port' }
    Object.assign(value, { serviceNamespace: ns, serviceName: name, servicePort: port as number })
  }
  if (mode === 'external') {
    const url = str(b.externalUrl)
    if (!validUrl(url)) return { ok: false, error: 'invalid_url' }
    const ca = str(b.caDataPem)
    if (ca && (ca.length > MAX_CA || !ca.includes('-----BEGIN CERTIFICATE-----'))) return { ok: false, error: 'invalid_ca' }
    const token = str(b.token)
    if (token.length > 4096) return { ok: false, error: 'invalid_token' }
    Object.assign(value, {
      externalUrl: url,
      ...(token ? { token } : {}),
      ...(b.clearToken === true ? { clearToken: true } : {}),
      ...(ca ? { caDataPem: ca } : {}),
      insecureSkipTlsVerify: b.insecureSkipTlsVerify === true,
    })
  }
  return { ok: true, value }
}

type Stored = {
  mode: string
  serviceNamespace: string | null
  serviceName: string | null
  servicePort: number | null
  externalUrl: string | null
  tokenEnc: string | null
  caDataPem: string | null
  insecureSkipTlsVerify: boolean
  matchers: string | null
  updatedBy: string
  updatedAt: Date
}

function toRow(s: Stored): MetricsSourceRow {
  const mode: MetricsSourceMode = s.mode === 'service' || s.mode === 'external' ? s.mode : 'auto'
  return {
    mode,
    ...(s.serviceNamespace ? { serviceNamespace: s.serviceNamespace } : {}),
    ...(s.serviceName ? { serviceName: s.serviceName } : {}),
    ...(s.servicePort ? { servicePort: s.servicePort } : {}),
    ...(s.externalUrl ? { externalUrl: s.externalUrl } : {}),
    ...(s.tokenEnc ? { token: decryptSecret(s.tokenEnc) } : {}),
    ...(s.caDataPem ? { caDataPem: s.caDataPem } : {}),
    insecureSkipTlsVerify: s.insecureSkipTlsVerify,
    ...(s.matchers ? { matchers: s.matchers } : {}),
    updatedBy: s.updatedBy,
    updatedAt: s.updatedAt.toISOString(),
  }
}

export async function getMetricsSource(tenantId: string, clusterId: string): Promise<MetricsSourceRow | null> {
  const row = await prisma.kubernetesMetricsSource.findFirst({ where: { tenantId, clusterId } })
  return row ? toRow(row) : null
}

/** What the interface may see of a source: everything but the token. */
export function toView(row: MetricsSourceRow | null): MetricsSourceView {
  if (!row) return { mode: 'auto', insecureSkipTlsVerify: false, hasToken: false }
  const { token, ...rest } = row
  return { ...rest, hasToken: !!token }
}

export async function saveMetricsSource(tenantId: string, clusterId: string, input: MetricsSourceInput, updatedBy: string): Promise<MetricsSourceView> {
  const before = await prisma.kubernetesMetricsSource.findFirst({ where: { tenantId, clusterId } })
  let tokenEnc: string | null = null
  if (input.mode === 'external') {
    if (input.token) tokenEnc = encryptSecret(input.token)
    // The stored token stays only for the address and TLS settings it was given for (origin.ts).
    else if (!input.clearToken && tokenReusable(before, input)) tokenEnc = before?.tokenEnc ?? null
  }
  const data = {
    mode: input.mode,
    serviceNamespace: input.mode === 'service' ? input.serviceNamespace ?? null : null,
    serviceName: input.mode === 'service' ? input.serviceName ?? null : null,
    servicePort: input.mode === 'service' ? input.servicePort ?? null : null,
    externalUrl: input.mode === 'external' ? input.externalUrl ?? null : null,
    tokenEnc,
    caDataPem: input.mode === 'external' ? input.caDataPem ?? null : null,
    insecureSkipTlsVerify: input.mode === 'external' && input.insecureSkipTlsVerify === true,
    matchers: input.matchers ?? null,
    updatedBy,
  }
  const row = await prisma.kubernetesMetricsSource.upsert({ where: { clusterId }, update: data, create: { clusterId, tenantId, ...data } })
  return toView(toRow(row))
}

export async function deleteMetricsSource(tenantId: string, clusterId: string): Promise<boolean> {
  const { count } = await prisma.kubernetesMetricsSource.deleteMany({ where: { tenantId, clusterId } })
  return count > 0
}
