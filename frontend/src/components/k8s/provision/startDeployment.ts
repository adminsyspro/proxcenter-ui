// The deploy wizard's call that starts a deployment, and the text of a
// refusal, read from what the provision route answered: its code when the
// wizard knows it, else its HTTP status. A refusal the server can explain is
// never left on the generic sentence.

import { nodeQuotaErrorText } from '@/components/k8s/license/quotaText'
import { randomId } from '@/lib/randomId'

// A root translator (useTranslations() without a namespace).
type Translate = ((key: any, values?: any) => string) & { has: (key: any) => boolean }

export type DeployAnswerBody = { error?: unknown; message?: unknown; vmids?: unknown; [field: string]: unknown } | null

/** The refusals of the infrastructure bricks: the sentence the Bricks step already shows for them. */
const BRICK_TEXT = new Map<string, string>([
  ['no_storages', 'csiStorageRequired'],
  ['invalid_storage', 'csiStorageRequired'],
  ['invalid_range', 'metallbRangeInvalid'],
  ['range_conflict', 'metallbRangeConflict'],
])

/** What the licence guards answer when Kubernetes is not licensed. */
const UNLICENSED = new Set(['Feature not licensed', 'Enterprise feature'])

/** A refusal without a code the wizard knows, by its HTTP status. */
function statusText(t: Translate, status: number): string {
  if (status === 401) return t('kubernetes.provision.error.session')
  if (status === 403) return t('kubernetes.provision.error.forbidden')
  if (status === 404) return t('kubernetes.provision.error.not_found')
  if (status === 409) return t('kubernetes.provision.error.conflict')
  if (status >= 500) return t('kubernetes.provision.error.server', { status })

  return t('kubernetes.provision.error.generic')
}

export function deployErrorText(t: Translate, status: number, body: DeployAnswerBody): string {
  // The K8S add-on: its node quota, or a node count the orchestrator cannot read.
  const quotaText = nodeQuotaErrorText(t, body)
  if (quotaText) return quotaText
  const code = typeof body?.error === 'string' ? body.error : ''
  if (code === 'invalid_request' && typeof body?.message === 'string') {
    return t('kubernetes.provision.error.invalid_request', { message: body.message })
  }
  if (code === 'vmid_taken' && Array.isArray(body?.vmids)) {
    return t('kubernetes.provision.error.vmid_taken', { vmids: body.vmids.join(', ') })
  }
  const brick = BRICK_TEXT.get(code)
  if (brick) return t(`kubernetes.provision.validation.${brick}`)
  if (UNLICENSED.has(code)) return t('kubernetes.provision.error.unlicensed')
  const key = `kubernetes.provision.error.${code}`

  // A name of Object.prototype (constructor...) is no code: t.has would find it.
  return code && !(code in Object.prototype) && t.has(key) ? t(key) : statusText(t, status)
}

// Each side names the other's field as undefined: the union narrows without strictNullChecks too.
export type DeployOutcome = { ok: true; runId: string; error?: undefined } | { ok: false; error: string; runId?: undefined }

/**
 * Asks for the deployment. One idempotency key per call (a click of Deploy):
 * a retry of the same request finds its run. randomId works over plain HTTP,
 * where crypto.randomUUID does not exist.
 */
export async function startDeployment(t: Translate, request: unknown): Promise<DeployOutcome> {
  let res: Response
  try {
    res = await fetch('/api/v1/k8s/clusters/provision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': randomId() },
      body: JSON.stringify(request),
    })
  } catch {
    return { ok: false, error: t('kubernetes.provision.error.network') }
  }
  const body = await res.json().catch(() => ({}))
  if (res.status === 202 && typeof body?.runId === 'string' && body.runId) return { ok: true, runId: body.runId }

  return { ok: false, error: deployErrorText(t, res.status, body) }
}
