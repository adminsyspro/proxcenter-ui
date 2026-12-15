// What the deployment form offers: the storage and ingress classes of the
// cluster, whether a LoadBalancer Service would get an address, and, for a
// namespace, its ConfigMaps and Secrets by name and key, and its quotas.
// Read with ProxCenter's own credential under the usual per-call deadline;
// every list is bounded and no value of a ConfigMap or Secret leaves here.

import { CoreV1Api, NetworkingV1Api, StorageV1Api } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { classifyK8sError, type K8sErrorCode } from './errors'
import { withDeadline } from './integrations'
import { loadBalancerPresent } from '../infra/detect'
import { CSI_DRIVER } from '../infra/bricks'
import { byCodeUnit } from '@/lib/codeUnitOrder'
import { OPTIONS_KEY_LIMIT, OPTIONS_LIST_LIMIT, type DeployOptions, type KeyedObject, type NamespaceOptions } from '../forms/options'

const DEFAULT_STORAGE_CLASS = 'storageclass.kubernetes.io/is-default-class'
const DEFAULT_INGRESS_CLASS = 'ingressclass.kubernetes.io/is-default-class'
const PULL_SECRET_TYPES = new Set(['kubernetes.io/dockerconfigjson', 'kubernetes.io/dockercfg'])
const TLS_SECRET_TYPE = 'kubernetes.io/tls'
// Not for a variable: Helm's own records of its releases, and tokens.
const HIDDEN_SECRET_TYPES = new Set(['helm.sh/release.v1', 'kubernetes.io/service-account-token', 'bootstrap.kubernetes.io/token'])

type Listed = { items?: any[]; metadata?: { _continue?: string; continue?: string } }

const byName = <T extends { name: string }>(a: T, b: T) => byCodeUnit(a.name, b.name)
const nameOf = (o: any) => String(o?.metadata?.name ?? '')
const isDefault = (o: any, annotation: string) => o?.metadata?.annotations?.[annotation] === 'true'
const more = (l: Listed) => !!(l?.metadata?._continue ?? l?.metadata?.continue)

/** The name and the keys of a ConfigMap or Secret, never a value. */
function keyed(o: any): KeyedObject {
  const keys = [...Object.keys(o?.data ?? {}), ...Object.keys(o?.binaryData ?? {}), ...Object.keys(o?.stringData ?? {})]
  return { name: nameOf(o), keys: [...new Set(keys)].sort(byCodeUnit).slice(0, OPTIONS_KEY_LIMIT) }
}

const quantities = (m: unknown): Record<string, string> => Object.fromEntries(Object.entries((m ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]))

async function namespaceOptions(core: CoreV1Api, namespace: string): Promise<NamespaceOptions> {
  const [configMaps, secrets, quotas]: Listed[] = await Promise.all([
    withDeadline(core.listNamespacedConfigMap({ namespace, limit: OPTIONS_LIST_LIMIT })),
    withDeadline(core.listNamespacedSecret({ namespace, limit: OPTIONS_LIST_LIMIT })),
    withDeadline(core.listNamespacedResourceQuota({ namespace, limit: OPTIONS_LIST_LIMIT })),
  ])
  const all = secrets?.items ?? []
  const typed = (pick: (type: string) => boolean) => all.filter(s => pick(String(s?.type ?? ''))).map(nameOf).filter(Boolean).sort(byCodeUnit)
  return {
    name: namespace,
    configMaps: (configMaps?.items ?? []).map(keyed).filter(c => c.name).sort(byName),
    secrets: all.filter(s => !HIDDEN_SECRET_TYPES.has(String(s?.type ?? '')) && !PULL_SECRET_TYPES.has(String(s?.type ?? ''))).map(keyed).filter(s => s.name).sort(byName),
    pullSecrets: typed(t => PULL_SECRET_TYPES.has(t)),
    tlsSecrets: typed(t => t === TLS_SECRET_TYPE),
    quotas: (quotas?.items ?? []).map(q => ({ name: nameOf(q), hard: quantities(q?.status?.hard ?? q?.spec?.hard), used: quantities(q?.status?.used) })).filter(q => q.name).sort(byName),
    truncated: more(configMaps) || more(secrets) || more(quotas),
  }
}

/**
 * The lists of the form for a cluster and, when given, one of its namespaces.
 * `serviceTypes` is left to the route, which knows the caller.
 */
export async function readDeployOptions(
  input: BuildKubeClientInput,
  namespace?: string,
): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: Omit<DeployOptions, 'serviceTypes'> }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const core = built.makeApiClient(CoreV1Api)
  try {
    const [classes, ingressClasses, loadBalancer, ns]: [Listed, Listed, boolean, NamespaceOptions | null] = await Promise.all([
      withDeadline(built.makeApiClient(StorageV1Api).listStorageClass({ limit: OPTIONS_LIST_LIMIT })),
      withDeadline(built.makeApiClient(NetworkingV1Api).listIngressClass({ limit: OPTIONS_LIST_LIMIT })),
      loadBalancerPresent(input),
      namespace ? namespaceOptions(core, namespace) : Promise.resolve(null),
    ])
    return {
      ok: true,
      value: {
        storageClasses: (classes?.items ?? [])
          .map(c => ({ name: nameOf(c), isDefault: isDefault(c, DEFAULT_STORAGE_CLASS), provisioner: String(c?.provisioner ?? ''), proxmox: c?.provisioner === CSI_DRIVER }))
          .filter(c => c.name).sort(byName),
        ingressClasses: (ingressClasses?.items ?? []).map(c => ({ name: nameOf(c), isDefault: isDefault(c, DEFAULT_INGRESS_CLASS) })).filter(c => c.name).sort(byName),
        loadBalancer,
        namespace: ns,
      },
    }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}
