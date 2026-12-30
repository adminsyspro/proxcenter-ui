// What the deployment form offers on a cluster and in a namespace: the lists
// the route /api/v1/k8s/clusters/[id]/deploy-options answers with. Names and
// keys only: no value of a ConfigMap or of a Secret ever travels here.

import type { QuotaUse, ServiceType } from './deployment'

export interface StorageClassOption { name: string; isDefault: boolean; provisioner: string; /** Volumes on the Proxmox storage, through its CSI driver. */ proxmox: boolean }
export interface IngressClassOption { name: string; isDefault: boolean }
export interface KeyedObject { name: string; keys: string[] }

export interface NamespaceOptions {
  name: string
  configMaps: KeyedObject[]
  /** Secrets a variable may read: not the registries' credentials, not Helm's releases, not tokens. */
  secrets: KeyedObject[]
  /** Secrets that hold a registry's credentials. */
  pullSecrets: string[]
  /** Secrets that hold a certificate and its key. */
  tlsSecrets: string[]
  quotas: QuotaUse[]
  /** A list reached its bound: an object may be missing from it, its name can still be typed. */
  truncated: boolean
}

export interface DeployOptions {
  storageClasses: StorageClassOption[]
  ingressClasses: IngressClassOption[]
  /** Something in the cluster gives a LoadBalancer Service its address. */
  loadBalancer: boolean
  /** The Service types the caller may ask for on this cluster. */
  serviceTypes: ServiceType[]
  namespace: NamespaceOptions | null
}

/** Objects of one list, at most. */
export const OPTIONS_LIST_LIMIT = 200
/** Keys kept of one object, at most. */
export const OPTIONS_KEY_LIMIT = 100
