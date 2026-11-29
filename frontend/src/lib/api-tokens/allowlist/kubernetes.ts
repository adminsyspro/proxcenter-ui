// PURE data module: imported by BOTH the proxy (D7) and
// principal.ts (D8). NO DB access, ever.
// ── Kubernetes domain ───────────────────────────────────────────────────────
// The tenant's clusters, imported or deployed onto Proxmox. A cluster belongs
// to a tenant, not to a connection (an imported one has none), so every entry
// is "fleet": a token restricted to connections cannot call them. The routes
// resolve the tenant strictly (resolveStrictTenant) and check the Kubernetes
// feature and their k8s.* permission themselves. No route serving a
// kubeconfig or pod logs is listed. Container registries belong to the tenant
// too; their secrets are never served.
import type { AllowlistEntry } from "./types"

const K8S_FILE = "src/app/api/v1/k8s/clusters"
/** Reads: k8s:read, or a write scope (both carry k8s.view). */
export const K8S_READ_SCOPES = ["k8s:read", "k8s:write", "k8s:provision"]
/** Static siblings Next serves before /clusters/{id}. */
const CLUSTER_ID_EXCLUDE = { id: ["provision", "validate"] } as const

type K8sEntry = Omit<AllowlistEntry, "tag" | "routeFile" | "pattern" | "perimeter"> & { file: string }

function k8sEntry({ file, ...entry }: K8sEntry): AllowlistEntry {
  const path = file ? `/${file.replaceAll(/\[(\w+)\]/g, "{$1}")}` : ""
  return {
    ...entry,
    tag: "Kubernetes",
    perimeter: "fleet",
    pattern: `/api/v1/k8s/clusters${path}`,
    routeFile: file ? `${K8S_FILE}/${file}/route.ts` : `${K8S_FILE}/route.ts`,
  }
}

/** An entry under /clusters/{id}. */
function clusterEntry(entry: K8sEntry): AllowlistEntry {
  return k8sEntry({ ...entry, segmentExclude: CLUSTER_ID_EXCLUDE })
}

const CLUSTER_404 = "A cluster of another tenant is 404."
const REGISTRY_404 = "A registry of another tenant is 404."
const REGISTRY_FILE = "src/app/api/v1/k8s/registries"

/** An entry under /api/v1/k8s/registries. */
function registryEntry({ file, ...entry }: K8sEntry): AllowlistEntry {
  const path = file ? `/${file.replaceAll(/\[(\w+)\]/g, "{$1}")}` : ""
  return {
    ...entry,
    tag: "Kubernetes",
    perimeter: "fleet",
    pattern: `/api/v1/k8s/registries${path}`,
    routeFile: file ? `${REGISTRY_FILE}/${file}/route.ts` : `${REGISTRY_FILE}/route.ts`,
  }
}

export const K8S_ENTRIES: AllowlistEntry[] = [
  k8sEntry({
    id: "k8s-clusters-list",
    method: "GET",
    file: "",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Kubernetes clusters",
    description: "The tenant's Kubernetes clusters, imported or deployed onto Proxmox (`source`), without any credential.",
    responseSchemaRef: "K8sClusterListResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-get",
    method: "GET",
    file: "[id]",
    requiredScopes: K8S_READ_SCOPES,
    summary: "One Kubernetes cluster and its health",
    description: `The cluster without its credential, and its health read from the cluster: \`state\` (healthy, degraded, unreachable), version, nodes ready and total. ${CLUSTER_404}`,
    queryParams: [{ name: "refresh", description: "1 reads the health again instead of the cached one" }],
    responseSchemaRef: "K8sClusterResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-resources",
    method: "GET",
    file: "[id]/resources",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Resources of a cluster",
    description: `The resources of one kind (node, namespace, pod, deployment, statefulset, daemonset, job, cronjob, service, ingress, configmap, pvc, pv, event), as summaries; with \`name\`, the one resource in full. Secrets are never served. ${CLUSTER_404}`,
    queryParams: [
      { name: "kind", description: "Kind of the resources", required: true },
      { name: "namespace", description: "Only this namespace (namespaced kinds)" },
      { name: "name", description: "The one resource of this name, in full" },
    ],
    responseSchemaRef: "K8sResourcesResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-events",
    method: "GET",
    file: "[id]/events",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Events of a cluster",
    description: `The cluster's Kubernetes events, newest first. ${CLUSTER_404}`,
    queryParams: [{ name: "namespace", description: "Only this namespace" }],
    responseSchemaRef: "K8sEventsResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-workers-get",
    method: "GET",
    file: "[id]/workers",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Layout of a deployed cluster",
    description: `A cluster ProxCenter deployed: its control-plane nodes and workers (name, IP, VMID, size), the addressing they live in, the running Kubernetes version and whether it can be upgraded, and the operation in progress if any. ${CLUSTER_404} An imported cluster is 409.`,
    responseSchemaRef: "K8sWorkersResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-upgrade-get",
    method: "GET",
    file: "[id]/upgrade",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Versions a deployed cluster can be upgraded to",
    description: `The releases reachable in one upgrade (one minor version at most), newest first, and the path to the newest release when it is further. \`candidates\` is null when the releases cannot be read. A Talos cluster is offered only the Kubernetes versions its Talos release runs. ${CLUSTER_404}`,
    responseSchemaRef: "K8sUpgradeOptionsResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-action",
    method: "POST",
    file: "[id]/actions",
    requiredScopes: ["k8s:write"],
    summary: "Act on a workload",
    description: `Restart a deployment, statefulset or daemonset, scale a deployment or statefulset, roll a deployment back to a revision, or delete a pod. ${CLUSTER_404}`,
    requestSchemaRef: "K8sClusterActionRequest",
    responseSchemaRef: "K8sOkResponse",
  }),
  clusterEntry({
    id: "k8s-node-cordon",
    method: "POST",
    file: "[id]/nodes/[node]/cordon",
    requiredScopes: ["k8s:write"],
    summary: "Cordon or uncordon a node",
    description: `\`unschedulable: true\` keeps new pods off the node, \`false\` lets them back. ${CLUSTER_404}`,
    requestSchemaRef: "K8sNodeCordonRequest",
    responseSchemaRef: "K8sOkResponse",
  }),
  clusterEntry({
    id: "k8s-node-drain",
    method: "POST",
    file: "[id]/nodes/[node]/drain",
    requiredScopes: ["k8s:write"],
    summary: "Drain a node",
    description: `Cordons the node and evicts its pods, honouring their disruption budgets; \`dryRun\` only lists what would be evicted. Pods of a DaemonSet stay. ${CLUSTER_404}`,
    requestSchemaRef: "K8sNodeDrainRequest",
    responseSchemaRef: "K8sDrainResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-delete",
    method: "DELETE",
    file: "[id]",
    requiredScopes: ["k8s:write"],
    // destroyNodes=true destroys the VMs of a deployed cluster: the handler
    // checks k8s.provision (and vm.delete on the connection) beyond k8s:write.
    secondaryPermissions: ["k8s.provision", "vm.delete"],
    summary: "Remove a cluster",
    description: `Removes the cluster from ProxCenter (k8s:write). With \`destroyNodes=true\`, a cluster ProxCenter deployed also has its Proxmox VMs destroyed, which needs k8s:provision and vms:delete as well. ${CLUSTER_404}`,
    queryParams: [{ name: "destroyNodes", description: "true destroys the VMs of a deployed cluster" }],
    responseSchemaRef: "K8sOkResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-workers",
    method: "POST",
    file: "[id]/workers",
    requiredScopes: ["k8s:provision"],
    summary: "Add or remove workers of a deployed cluster",
    description: `Adds workers (\`add\`: IP, VMID, optional size) or removes them (\`remove\`: names) through OpenTofu, in the background: follow it with GET .../workers. A worker added after an upgrade runs the cluster's current version. ${CLUSTER_404}`,
    requestSchemaRef: "K8sClusterWorkersRequest",
    responseSchemaRef: "K8sAcceptedResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-upgrade",
    method: "POST",
    file: "[id]/upgrade",
    requiredScopes: ["k8s:provision"],
    summary: "Upgrade a deployed cluster",
    description: `Raises the cluster's Kubernetes version to \`version\`, one of the candidates of GET .../upgrade, in the background: the control plane first, then the workers, one node at a time. Follow it with GET .../workers (\`status\` scaling, phase upgrade). ${CLUSTER_404}`,
    requestSchemaRef: "K8sClusterUpgradeRequest",
    responseSchemaRef: "K8sAcceptedResponse",
  }),
  clusterEntry({
    id: "k8s-cluster-pull-secret",
    method: "POST",
    file: "[id]/pull-secrets",
    requiredScopes: ["k8s:write"],
    summary: "Write an image pull secret",
    description: `Writes a \`kubernetes.io/dockerconfigjson\` secret for one of the tenant's registries into a namespace of the cluster (201 created, 200 replaced when ProxCenter wrote it, 409 when a secret of that name was not written by ProxCenter), and adds it to the service account's \`imagePullSecrets\` when \`serviceAccount\` is given. The registry needs a user and a secret. ${CLUSTER_404}`,
    requestSchemaRef: "K8sPullSecretRequest",
    responseSchemaRef: "K8sPullSecretResponse",
  }),
  clusterEntry({
    id: "k8s-helm-releases",
    method: "GET",
    file: "[id]/helm/releases",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Helm releases of a cluster",
    description: `Read from the release secrets (\`helm.sh/release.v1\`, 500 at most, \`truncated\` beyond): each release with its latest revision, status, chart and app version. \`pending\` marks a release whose chart details come with the next read. ${CLUSTER_404}`,
    responseSchemaRef: "K8sHelmReleasesResponse",
  }),
  clusterEntry({
    id: "k8s-helm-release-history",
    method: "GET",
    file: "[id]/helm/releases/[namespace]/[name]",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Revisions of a Helm release",
    description: `Newest first, with status, chart, app version and description. ${CLUSTER_404}`,
    responseSchemaRef: "K8sHelmHistoryResponse",
  }),
  clusterEntry({
    id: "k8s-helm-release-revision",
    method: "GET",
    file: "[id]/helm/releases/[namespace]/[name]/revisions/[revision]",
    requiredScopes: K8S_READ_SCOPES,
    summary: "One revision of a Helm release",
    description: `Notes, user-supplied and computed values, rendered manifest and hooks. What could be a secret is masked as \`[redacted:<8 hex>]\` (values under a secret-like key, Secret and ConfigMap data, environment values, and those values wherever they appear): the same value masks the same way while the server runs, so two revisions compare. \`manifest\` is null when it cannot be parsed. ${CLUSTER_404}`,
    responseSchemaRef: "K8sHelmRevisionResponse",
  }),
  clusterEntry({
    id: "k8s-helm-rollback",
    method: "POST",
    file: "[id]/helm/releases/[namespace]/[name]/rollback",
    requiredScopes: ["k8s:write"],
    summary: "Roll a Helm release back",
    description: `Runs \`helm rollback\` to \`revision\` in the background, hooks included (5 min at most each): 202 with the operation, to follow with GET .../helm/operations/{opId}. One operation at a time per release (409), three at a time in all (429). ${CLUSTER_404}`,
    requestSchemaRef: "K8sHelmRollbackRequest",
    responseSchemaRef: "K8sHelmOperationResponse",
  }),
  clusterEntry({
    id: "k8s-helm-uninstall",
    method: "POST",
    file: "[id]/helm/releases/[namespace]/[name]/uninstall",
    requiredScopes: ["k8s:write"],
    summary: "Uninstall a Helm release",
    description: `Runs \`helm uninstall\` in the background, hooks included: the release's resources are deleted, and its history too unless \`keepHistory\`. 202 with the operation, to follow with GET .../helm/operations/{opId}. ${CLUSTER_404}`,
    requestSchemaRef: "K8sHelmUninstallRequest",
    responseSchemaRef: "K8sHelmOperationResponse",
  }),
  clusterEntry({
    id: "k8s-helm-operation",
    method: "GET",
    file: "[id]/helm/operations/[opId]",
    requiredScopes: K8S_READ_SCOPES,
    summary: "A Helm operation",
    description: `A rollback or an uninstall started on the cluster: \`running\`, \`succeeded\` or \`failed\` with Helm's error. Kept an hour after it ends. ${CLUSTER_404}`,
    responseSchemaRef: "K8sHelmOperationResponse",
  }),
  clusterEntry({
    id: "k8s-gitops",
    method: "GET",
    file: "[id]/gitops",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Argo CD and Flux objects of a cluster",
    description: `Read from their custom resources when installed: Argo CD Applications, ApplicationSets and AppProjects, Flux Kustomizations, HelmReleases and GitRepositories (500 at most per kind, \`truncated\` beyond), each with its source, revision, sync and health states and the actions it accepts. \`failed\` lists the kinds installed but unreadable (RBAC). ${CLUSTER_404}`,
    responseSchemaRef: "K8sGitOpsListResponse",
  }),
  clusterEntry({
    id: "k8s-gitops-object",
    method: "GET",
    file: "[id]/gitops/[kind]/[namespace]/[name]",
    requiredScopes: K8S_READ_SCOPES,
    summary: "One Argo CD or Flux object",
    description: `Its row, conditions, managed resources (Argo CD resources, Flux inventory) and history. ${CLUSTER_404}`,
    responseSchemaRef: "K8sGitOpsObjectResponse",
  }),
  clusterEntry({
    id: "k8s-gitops-action",
    method: "POST",
    file: "[id]/gitops/[kind]/[namespace]/[name]",
    requiredScopes: ["k8s:write"],
    summary: "Sync, suspend or resume an Argo CD or Flux object",
    description: `Asks the controller, which does the work. Argo CD Application: \`sync\` starts a sync operation, \`suspend\` turns automated sync off (its prune and self-heal settings kept for \`resume\`). Flux Kustomization, HelmRelease, GitRepository: \`sync\` requests a reconcile (the source first, like \`flux reconcile --with-source\`), \`suspend\` and \`resume\` set \`spec.suspend\`; \`requestedAt\` lets a caller follow the reconcile in \`lastHandledReconcileAt\`. 409 when the object does not accept the action now (a sync already running, already suspended) or changed meanwhile. ${CLUSTER_404}`,
    requestSchemaRef: "K8sGitOpsActionRequest",
    responseSchemaRef: "K8sGitOpsActionResponse",
  }),
  clusterEntry({
    id: "k8s-integrations",
    method: "GET",
    file: "[id]/integrations",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Optional components of a cluster",
    description: `Which optional components the cluster runs: \`trivy\` (Trivy Operator, from the API groups served), \`opencost\` (OpenCost, from its Service label). ${CLUSTER_404}`,
    responseSchemaRef: "K8sIntegrationsResponse",
  }),
  clusterEntry({
    id: "k8s-vulnerabilities",
    method: "GET",
    file: "[id]/vulnerabilities",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Vulnerability reports of a cluster",
    description: `Trivy Operator's reports, one per workload container (2,000 at most, \`truncated\` beyond), worst first: workload, container, image and the count of findings by severity. A report not summarised yet comes back \`pending\` with its identity only; at most 50 are read in full per call, the rest with the next one. 404 when Trivy Operator is not installed. ${CLUSTER_404}`,
    responseSchemaRef: "K8sVulnerabilitiesResponse",
  }),
  clusterEntry({
    id: "k8s-vulnerability-report",
    method: "GET",
    file: "[id]/vulnerabilities/[namespace]/[name]",
    requiredScopes: K8S_READ_SCOPES,
    summary: "One vulnerability report",
    description: `Every finding of the image, most severe first: identifier, severity, package, installed and fixed versions, title, link and score. ${CLUSTER_404}`,
    responseSchemaRef: "K8sVulnerabilityReportResponse",
  }),
  clusterEntry({
    id: "k8s-costs",
    method: "GET",
    file: "[id]/costs",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Cost allocation of a cluster",
    description: `OpenCost's allocation over \`window\` (24h, 7d, 30d; 7d by default), by \`aggregate\` (namespace, controller, node; namespace by default): CPU, RAM, volume, network and GPU costs, total and efficiency (used over requested) per row, idle capacity included. Read through the API server's service proxy, kept five minutes. \`pricing\` says what the amounts rest on: the cluster's prices set in ProxCenter (\`proxcenter\`, with their currency, applied to OpenCost's quantities), OpenCost's custom prices, or its default ones (GCP us-central1 list prices, US dollars). 404 when OpenCost is not installed. ${CLUSTER_404}`,
    responseSchemaRef: "K8sCostsResponse",
  }),
  clusterEntry({
    id: "k8s-cost-rates",
    method: "GET",
    file: "[id]/costs/rates",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Cost prices of a cluster",
    description: `The cluster's prices set in ProxCenter (null when it uses OpenCost's), with the inputs of the from-a-server calculation, and \`capacity\`: the per-host vCPUs and RAM of the Proxmox hosts running the cluster's VMs, from ProxCenter's inventory cache (null for an imported cluster or a cold cache). ${CLUSTER_404}`,
    responseSchemaRef: "K8sCostRatesResponse",
  }),
  clusterEntry({
    id: "k8s-cost-rates-save",
    method: "PUT",
    file: "[id]/costs/rates",
    requiredScopes: ["k8s:write"],
    summary: "Set the cost prices of a cluster",
    description: `Either the rates themselves (\`cpu\` per vCPU hour, \`ram\` per GiB hour, \`storage\` per GiB hour), or \`basis\`: a server's monthly cost split between CPU and RAM by \`cpuShare\`, over its vCPUs and GiB of RAM and 730 hours, and optionally the storage's monthly cost over its GiB. Applied to OpenCost's quantities; nothing is written into the cluster. ${CLUSTER_404}`,
    requestSchemaRef: "K8sCostRatesRequest",
    responseSchemaRef: "K8sCostRatesSaved",
  }),
  clusterEntry({
    id: "k8s-cost-rates-reset",
    method: "DELETE",
    file: "[id]/costs/rates",
    requiredScopes: ["k8s:write"],
    summary: "Go back to OpenCost's prices",
    description: `Removes the cluster's ProxCenter prices; the costs page shows OpenCost's amounts again. 404 when none were set. ${CLUSTER_404}`,
    responseSchemaRef: "SuccessResponse",
  }),
  registryEntry({
    id: "k8s-registries-list",
    method: "GET",
    file: "",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Container registries",
    description: "The tenant's container registries (generic OCI, Harbor, GitLab, GHCR, Docker Hub) and their last check, never their secret.",
    responseSchemaRef: "K8sRegistryListResponse",
  }),
  registryEntry({
    id: "k8s-registry-create",
    method: "POST",
    file: "",
    requiredScopes: ["k8s:write"],
    summary: "Add a container registry",
    description: "Saves the registry with its secret encrypted, then checks it with its credentials; the answer carries the check. A name already used by the tenant is 409.",
    requestSchemaRef: "K8sRegistryRequest",
    responseSchemaRef: "K8sRegistryResponse",
  }),
  registryEntry({
    id: "k8s-registry-update",
    method: "PATCH",
    file: "[id]",
    requiredScopes: ["k8s:write"],
    summary: "Change a container registry",
    description: `The whole registry as on creation; an empty \`secret\` keeps the stored one, \`clearSecret: true\` removes it. Checked again. ${REGISTRY_404}`,
    requestSchemaRef: "K8sRegistryRequest",
    responseSchemaRef: "K8sRegistryResponse",
  }),
  registryEntry({
    id: "k8s-registry-delete",
    method: "DELETE",
    file: "[id]",
    requiredScopes: ["k8s:write"],
    summary: "Remove a container registry",
    description: `Forgets the registry and its credentials. Pull secrets already written into clusters stay. ${REGISTRY_404}`,
    responseSchemaRef: "K8sOkResponse",
  }),
  registryEntry({
    id: "k8s-registry-check",
    method: "POST",
    file: "[id]/check",
    requiredScopes: ["k8s:write"],
    summary: "Check a container registry",
    description: `Reaches the registry with its credentials and keeps the result as its last check (\`lastCheckOk\`, \`lastCheckError\`). ${REGISTRY_404}`,
    responseSchemaRef: "K8sRegistryResponse",
  }),
  registryEntry({
    id: "k8s-registry-repositories",
    method: "GET",
    file: "[id]/repositories",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Repositories of a registry",
    description: `Read from the registry, up to 1,000 (\`truncated\` beyond). 502 with the reason when the registry fails. ${REGISTRY_404}`,
    responseSchemaRef: "K8sRegistryRepositoriesResponse",
  }),
  registryEntry({
    id: "k8s-registry-tags",
    method: "GET",
    file: "[id]/tags",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Tags of a repository",
    description: `Up to 500 tags of the repository the \`ref\` of the repositories list names. ${REGISTRY_404}`,
    queryParams: [{ name: "ref", description: "The repository's `ref` from the repositories list", required: true }],
    responseSchemaRef: "K8sRegistryTagsResponse",
  }),
  registryEntry({
    id: "k8s-registry-usage",
    method: "GET",
    file: "[id]/usage",
    requiredScopes: K8S_READ_SCOPES,
    summary: "Workloads running a registry's images",
    description: `For each repository of the registry, the workloads (Deployment, StatefulSet, DaemonSet, CronJob, Job) of the tenant's clusters whose containers run one of its images, and how each cluster was read. Read at most every 30 s. ${REGISTRY_404}`,
    queryParams: [{ name: "refresh", description: "1 reads the clusters again (not within 5 s of the last read)" }],
    responseSchemaRef: "K8sRegistryUsageResponse",
  }),
  k8sEntry({
    id: "k8s-provision-create",
    method: "POST",
    file: "provision",
    requiredScopes: ["k8s:provision"],
    summary: "Deploy a Kubernetes cluster onto Proxmox",
    description:
      "Creates the VMs of a Talos, k3s, RKE2 or kubeadm cluster on a Proxmox connection with OpenTofu, in the background. Answers at once with a `runId`: follow it with GET .../provision/{runId} until `status` is `completed` or `failed`, then register the cluster with POST .../provision/{runId}/register. One deployment runs at a time per connection.",
    requestSchemaRef: "K8sProvisionCreateRequest",
    responseSchemaRef: "K8sProvisionStartedResponse",
  }),
  k8sEntry({
    id: "k8s-provision-get",
    method: "GET",
    file: "provision/[runId]",
    requiredScopes: ["k8s:provision"],
    summary: "Progress of a deployment",
    description: "The deployment's `status` (pending, running, completed, failed, scaling, destroying, destroyed), phase and progress, and its nodes once completed. Never a kubeconfig. A deployment of another tenant is 404.",
    responseSchemaRef: "K8sProvisionRunResponse",
  }),
  k8sEntry({
    id: "k8s-provision-logs",
    method: "GET",
    file: "provision/[runId]/logs",
    requiredScopes: ["k8s:provision"],
    summary: "Log of a deployment",
    description: "The deployment's log lines, newest first, with every secret redacted.",
    queryParams: [{ name: "limit", description: "How many lines (default 200)" }],
    responseSchemaRef: "K8sProvisionLogsResponse",
  }),
  k8sEntry({
    id: "k8s-provision-register",
    method: "POST",
    file: "provision/[runId]/register",
    requiredScopes: ["k8s:provision"],
    summary: "Register a deployed cluster",
    description:
      "Adds the cluster of a completed deployment to ProxCenter, under the deployment's name and connection; idempotent (200 with the same `clusterId` when already registered). Nothing in the body is read.",
    responseSchemaRef: "K8sRegisterResponse",
  }),
]
