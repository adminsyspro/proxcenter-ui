import { requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { PERMISSIONS } from '@/lib/rbac'

/**
 * Guard of the routes that deploy, change or destroy cluster VMs: k8s.provision
 * held globally (they act on the tenant's Proxmox estate, a cluster scope does
 * not stand in for it), Enterprise like all of Kubernetes.
 */
export async function requireK8sProvision(): Promise<Response | null> {
  return requireK8sTenantPermission(PERMISSIONS.K8S_PROVISION)
}
