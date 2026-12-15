import type { DeployForm, EditLocks } from '@/lib/k8s/forms/deployment'
import type { DeployOptions } from '@/lib/k8s/forms/options'

/** What every tab of the deployment form is given. */
export interface TabProps {
  form: DeployForm
  /** Lays a change over the form. */
  set: (patch: Partial<DeployForm>) => void
  /** What is wrong with a field ("ports.0.containerPort"), worded; null when nothing is or it is too early to say. */
  err: (path: string) => string | null
  /** The cluster's and the namespace's lists; null until read. */
  options: DeployOptions | null
  /** An existing Deployment is edited: its name, namespace, Service, Ingress and volume are not written. */
  edit: boolean
  /** What of the Deployment edited the form cannot show: read only here. */
  locks: EditLocks | null
  /** Opens the YAML of the Deployment edited, for what the form leaves to it. */
  onEditYaml?: () => void
}
