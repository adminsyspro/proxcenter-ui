import { DOCKER_HUB } from './imageRef'

// What the image pull secret dialog sends, checked; and the .dockerconfigjson
// the kubelet reads.

/** The key kubelets match Docker Hub images against (what `kubectl create secret docker-registry` writes). */
export const DOCKER_HUB_AUTH_KEY = 'https://index.docker.io/v1/'

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

export interface PullSecretRequest {
  registryId: string
  namespace: string
  name: string
  serviceAccount: string | null
}

export function parsePullSecretRequest(body: unknown): { ok: true; value: PullSecretRequest; error?: undefined } | { ok: false; error: string; value?: undefined } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const registryId = s(b.registryId)
  const namespace = s(b.namespace)
  const name = s(b.name)
  const serviceAccount = s(b.serviceAccount) || null
  if (!registryId) return { ok: false, error: 'invalid_registry' }
  if (namespace.length > 63 || !DNS_LABEL.test(namespace)) return { ok: false, error: 'invalid_namespace' }
  if (name.length > 253 || !DNS_SUBDOMAIN.test(name)) return { ok: false, error: 'invalid_name' }
  if (serviceAccount && (serviceAccount.length > 253 || !DNS_SUBDOMAIN.test(serviceAccount))) return { ok: false, error: 'invalid_service_account' }
  return { ok: true, value: { registryId, namespace, name, serviceAccount } }
}

/** The secret a removal names, from its query string. */
export function parsePullSecretTarget(namespace: unknown, name: unknown): { ok: true; value: { namespace: string; name: string }; error?: undefined } | { ok: false; error: string; value?: undefined } {
  const ns = typeof namespace === 'string' ? namespace.trim() : ''
  const n = typeof name === 'string' ? name.trim() : ''
  if (ns.length > 63 || !DNS_LABEL.test(ns)) return { ok: false, error: 'invalid_namespace' }
  if (n.length > 253 || !DNS_SUBDOMAIN.test(n)) return { ok: false, error: 'invalid_name' }
  return { ok: true, value: { namespace: ns, name: n } }
}

export function dockerConfigJson(registryHost: string, username: string, secret: string): string {
  const key = registryHost === DOCKER_HUB ? DOCKER_HUB_AUTH_KEY : registryHost
  const auth = Buffer.from(`${username}:${secret}`, 'utf8').toString('base64')
  return JSON.stringify({ auths: { [key]: { username, password: secret, auth } } })
}
