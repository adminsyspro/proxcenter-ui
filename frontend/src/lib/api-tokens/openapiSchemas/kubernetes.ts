// Kubernetes domain: the tenant's clusters, imported or deployed onto Proxmox.
const NODE_SPEC = {
  type: "object",
  required: ["name", "ip", "vmid"],
  properties: {
    name: { type: "string" },
    ip: { type: "string", description: "IPv4 address of the VM" },
    vmid: { type: "integer" },
    cores: { type: "integer", description: "Workers only: a size of their own" },
    memory: { type: "integer", description: "MiB" },
    disk: { type: "integer", description: "GiB" },
    pveNode: { type: "string", description: "The Proxmox host of the VM; absent: the request's pveNode" },
  },
}

const CLUSTER = {
  type: "object",
  description: "A cluster as registered, never with its credential",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    distro: { type: "string", description: "talos, k3s, rke2, kubeadm, or the distribution of an imported cluster" },
    source: { type: "string", enum: ["imported", "deployed"] },
    apiServerUrl: { type: "string" },
    version: { type: ["string", "null"] },
    healthState: { type: ["string", "null"] },
    proxmoxConnectionId: { type: ["string", "null"], description: "Deployed clusters: the connection their VMs live on" },
    provisioningRunId: { type: ["string", "null"], description: "Deployed clusters: their deployment" },
    createdAt: { type: "string", format: "date-time" },
  },
  additionalProperties: true,
}

const ITEM = {
  type: "object",
  properties: {
    kind: { type: "string" },
    namespace: { type: "string" },
    name: { type: "string" },
    uid: { type: "string" },
    createdAt: { type: "string", format: "date-time" },
    summary: { type: "object", additionalProperties: { type: "string" }, description: "The columns of the kind (status, ready, restarts...)" },
  },
}

const ACCEPTED = {
  type: "object",
  properties: { status: { type: "string", description: "The deployment's new status (scaling)" } },
  additionalProperties: true,
}

const LAYOUT = {
  type: ["object", "null"],
  properties: {
    controlPlane: { type: "array", items: NODE_SPEC },
    workers: { type: "array", items: NODE_SPEC },
    gateway: { type: "string" },
    subnetPrefix: { type: "integer" },
    controlPlaneVip: { type: "string", description: "kubeadm only" },
    workerCores: { type: "integer" },
    workerMemory: { type: "integer" },
    workerDisk: { type: "integer" },
    changeable: { type: "boolean", description: "Whether its workers can change" },
    version: { type: "string", description: "The Kubernetes release the nodes run" },
    upgradable: { type: "boolean" },
    talosVersion: { type: "string", description: "Talos only: its release, which bounds the Kubernetes versions it runs" },
  },
}

const REGISTRY = {
  type: "object",
  description: "A container registry, never with its secret",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    kind: { type: "string", enum: ["generic", "harbor", "gitlab", "ghcr", "dockerhub"] },
    apiUrl: { type: "string", description: "Where the listing API answers" },
    registryHost: { type: "string", description: "Host of the image references and of the pull secrets" },
    namespace: { type: ["string", "null"], description: "Docker Hub namespace, GHCR owner, GitLab group or project path" },
    username: { type: ["string", "null"] },
    hasSecret: { type: "boolean" },
    hasCa: { type: "boolean" },
    insecureSkipTlsVerify: { type: "boolean" },
    lastCheckAt: { type: ["string", "null"], format: "date-time" },
    lastCheckOk: { type: ["boolean", "null"] },
    lastCheckError: { type: ["string", "null"], description: "unreachable, timeout, tls, auth_failed, not_found, blocked, too_large, bad_response" },
    createdAt: { type: "string", format: "date-time" },
  },
}

const HELM_CATALOG_PACKAGE = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    version: { type: "string" },
    appVersion: { type: "string" },
    logoImageId: { type: "string" },
    stars: { type: "integer" },
    official: { type: "boolean" },
    signed: { type: "boolean" },
    deprecated: { type: "boolean" },
    hasSchema: { type: "boolean", description: "The chart ships a values JSON schema" },
    repo: { type: "object", properties: { name: { type: "string" }, displayName: { type: "string" }, organization: { type: "string" }, official: { type: "boolean" }, verifiedPublisher: { type: "boolean" } } },
    security: { type: "object", description: "Vulnerabilities of the chart's images, when Artifact Hub has a report", properties: { critical: { type: "integer" }, high: { type: "integer" }, medium: { type: "integer" }, low: { type: "integer" }, unknown: { type: "integer" } } },
  },
} as const

const HELM_RELEASE_CHART_BODY = {
  source: { type: "object", required: ["type", "repo", "chart"], properties: { type: { type: "string", enum: ["artifacthub"] }, repo: { type: "string" }, chart: { type: "string" } } },
  version: { type: "string", description: "The chart version" },
  digest: { type: "string", description: "The archive digest the chart inspection gave" },
  values: { type: "string", description: "The whole values.yaml as edited (2 MB body at most); only what differs from the chart's defaults reaches Helm" },
} as const

const HELM_REVISION = {
  type: "object",
  properties: {
    revision: { type: "integer" },
    status: { type: "string", enum: ["deployed", "failed", "superseded", "uninstalled", "uninstalling", "pending-install", "pending-upgrade", "pending-rollback", "unknown"] },
    chart: { type: "string" },
    chartVersion: { type: "string" },
    appVersion: { type: "string" },
    description: { type: "string" },
    updatedAt: { type: "string", format: "date-time" },
  },
}

const VULN_ROW = {
  type: "object",
  properties: {
    namespace: { type: "string" },
    name: { type: "string", description: "The report's name" },
    workloadKind: { type: "string" },
    workloadName: { type: "string" },
    container: { type: "string" },
    image: { type: "string" },
    critical: { type: "integer" },
    high: { type: "integer" },
    medium: { type: "integer" },
    low: { type: "integer" },
    unknown: { type: "integer" },
    scannedAt: { type: "string", format: "date-time" },
    pending: { type: "boolean", description: "Counts come with a later call" },
  },
}

const COST_BASIS = {
  type: "object",
  description: "A server's monthly cost and capacity the rates are derived from",
  properties: {
    serverMonthly: { type: "number", exclusiveMinimum: 0 },
    cpuShare: { type: "number", minimum: 0, maximum: 1, description: "Part of the server's cost that is its CPU" },
    vcpus: { type: "number", exclusiveMinimum: 0 },
    ramGib: { type: "number", exclusiveMinimum: 0 },
    storageMonthly: { type: "number", minimum: 0 },
    storageGib: { type: "number", exclusiveMinimum: 0 },
  },
}

const COST_RATES = {
  type: "object",
  properties: {
    currency: { type: "string" },
    cpu: { type: "number" },
    ram: { type: "number" },
    storage: { type: "number" },
    basis: COST_BASIS,
    updatedBy: { type: "string" },
    updatedAt: { type: "string", format: "date-time" },
  },
}

const GITOPS_ROW = {
  type: "object",
  properties: {
    tool: { type: "string", enum: ["argocd", "flux"] },
    kind: { type: "string", enum: ["Application", "ApplicationSet", "AppProject", "Kustomization", "HelmRelease", "GitRepository"] },
    namespace: { type: "string" },
    name: { type: "string" },
    sync: { type: "string", enum: ["synced", "out_of_sync", "failed", "unknown", "none"] },
    health: { type: "string", enum: ["healthy", "progressing", "degraded", "suspended", "missing", "unknown", "none"] },
    suspended: { type: "boolean" },
    autoSync: { type: "boolean", description: "Application: automated sync is on" },
    operating: { type: "boolean", description: "Application: a sync is running" },
    source: { type: "string", description: "Repository URL, or the Flux source reference" },
    path: { type: "string", description: "Path or chart" },
    targetRevision: { type: "string" },
    revision: { type: "string", description: "Revision applied, shortened" },
    destination: { type: "string" },
    targetNamespace: { type: "string", description: "The namespace it deploys into" },
    message: { type: "string", description: "The controller's reason when not synced or healthy" },
    updatedAt: { type: "string", format: "date-time" },
    count: { type: "integer", description: "ApplicationSet: applications generated; AppProject: applications attached" },
    actions: { type: "array", items: { type: "string", enum: ["sync", "suspend", "resume"] } },
  },
}

export const K8S_REQUEST_SCHEMAS: Record<string, Record<string, unknown>> = {
  K8sRegistryRequest: {
    type: "object",
    required: ["name", "kind"],
    description: "dockerhub and ghcr have fixed endpoints and need `namespace` (GHCR also a token in `secret`); gitlab needs `apiUrl`, `registryHost` and `namespace`; generic and harbor need `apiUrl` (HTTPS).",
    properties: {
      name: { type: "string", maxLength: 64 },
      kind: { type: "string", enum: ["generic", "harbor", "gitlab", "ghcr", "dockerhub"] },
      apiUrl: { type: "string", description: "https://..." },
      registryHost: { type: "string", description: "gitlab only: the registry host (registry.gitlab.com)" },
      namespace: { type: "string" },
      username: { type: "string" },
      secret: { type: "string", description: "Password or token; on a change, empty keeps the stored one" },
      clearSecret: { type: "boolean", description: "On a change: remove the stored secret" },
      caDataPem: { type: "string", description: "PEM of the CA that signed the registry's certificate (generic, harbor, gitlab)" },
      keepCa: { type: "boolean", description: "On a change without `caDataPem`: keep the stored CA instead of removing it" },
      insecureSkipTlsVerify: { type: "boolean", default: false },
    },
  },
  K8sManifestApplyRequest: {
    type: "object",
    required: ["yaml", "mode"],
    properties: {
      yaml: { type: "string", description: "One or several YAML documents (or a List)" },
      mode: { type: "string", enum: ["edit", "import"] },
      dryRun: { type: "boolean", default: true },
      namespace: { type: "string", description: "import: namespace of namespaced objects that have none" },
      expect: { type: "object", description: "edit: the object edited", properties: { kind: { type: "string" }, namespace: { type: "string" }, name: { type: "string" } } },
    },
  },
  K8sNamespaceSettingsRequest: {
    type: "object",
    properties: {
      labels: { type: "object", additionalProperties: { type: "string" }, description: "Labels other than the reserved ones (kubernetes.io, k8s.io, argoproj.io, fluxcd.io)" },
      annotations: { type: "object", additionalProperties: { type: "string" } },
      podSecurity: { type: ["string", "null"], enum: ["privileged", "baseline", "restricted", null], description: "Pod Security admission level enforced on the namespace" },
      quota: {
        type: ["object", "null"],
        description: "ProxCenter's quota; null or absent for none",
        properties: {
          cpu: { type: ["string", "null"], description: "CPU requests: cores or millicores (4, 500m)" },
          memory: { type: ["string", "null"], description: "Memory requests (8Gi, 512Mi)" },
          pods: { type: ["integer", "null"], minimum: 1 },
        },
      },
    },
  },
  K8sNamespaceCreateRequest: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "DNS label, 63 characters at most" },
      labels: { type: "object", additionalProperties: { type: "string" } },
      annotations: { type: "object", additionalProperties: { type: "string" } },
      podSecurity: { type: ["string", "null"], enum: ["privileged", "baseline", "restricted", null] },
      quota: { type: ["object", "null"], properties: { cpu: { type: ["string", "null"] }, memory: { type: ["string", "null"] }, pods: { type: ["integer", "null"] } } },
    },
  },
  K8sPullSecretRequest: {
    type: "object",
    required: ["registryId", "namespace", "name"],
    properties: {
      registryId: { type: "string" },
      namespace: { type: "string" },
      name: { type: "string", description: "Name of the secret" },
      serviceAccount: { type: "string", description: "Service account of the namespace to add the secret to (default for example)" },
    },
  },
  K8sHelmRollbackRequest: {
    type: "object",
    required: ["revision"],
    properties: { revision: { type: "integer", minimum: 1, description: "The revision to roll back to" } },
  },
  K8sHelmChartInspectRequest: {
    type: "object",
    required: ["source"],
    properties: {
      source: { type: "object", required: ["type", "repo", "chart"], properties: { type: { type: "string", enum: ["artifacthub"] }, repo: { type: "string" }, chart: { type: "string" } } },
      version: { type: "string", description: "A chart version (default: the latest)" },
    },
  },
  K8sHelmReleaseInstallRequest: {
    type: "object",
    required: ["source", "version", "digest", "namespace", "release", "values"],
    properties: {
      ...HELM_RELEASE_CHART_BODY,
      namespace: { type: "string", description: "The namespace to install into, created when missing" },
      release: { type: "string", description: "The release name (53 characters at most)" },
    },
  },
  K8sHelmReleaseUpgradeRequest: {
    type: "object",
    required: ["source", "version", "digest", "values"],
    properties: HELM_RELEASE_CHART_BODY,
  },
  K8sHelmUninstallRequest: {
    type: "object",
    properties: { keepHistory: { type: "boolean", default: false, description: "Keep the release history, marked uninstalled" } },
  },
  K8sCostRatesRequest: {
    type: "object",
    required: ["currency"],
    properties: {
      currency: { type: "string", enum: ["EUR", "USD", "GBP", "CHF", "CAD", "AUD", "JPY", "KRW", "CNY"] },
      cpu: { type: "number", minimum: 0, description: "Per vCPU hour" },
      ram: { type: "number", minimum: 0, description: "Per GiB of RAM hour" },
      storage: { type: "number", minimum: 0, description: "Per GiB of volume hour" },
      basis: COST_BASIS,
    },
  },
  K8sTrafficPolicyRequest: {
    type: "object",
    required: ["namespace", "workload"],
    properties: { namespace: { type: "string" }, workload: { type: "string", description: "Deployment, StatefulSet or DaemonSet name" } },
  },
  K8sGitOpsActionRequest: {
    type: "object",
    required: ["action"],
    properties: { action: { type: "string", enum: ["sync", "suspend", "resume"] } },
  },
  K8sClusterActionRequest: {
    type: "object",
    required: ["action", "kind", "namespace", "name"],
    properties: {
      action: { type: "string", enum: ["restart", "scale", "rollback", "delete"] },
      kind: { type: "string", enum: ["deployment", "statefulset", "daemonset", "pod"], description: "restart: deployment, statefulset, daemonset; scale: deployment, statefulset; rollback: deployment; delete: pod" },
      namespace: { type: "string" },
      name: { type: "string" },
      replicas: { type: "integer", minimum: 0, description: "scale only" },
      revision: { type: "integer", minimum: 1, description: "rollback only: the deployment revision to return to" },
    },
  },
  K8sNodeCordonRequest: {
    type: "object",
    required: ["unschedulable"],
    properties: { unschedulable: { type: "boolean", description: "true cordons, false uncordons" } },
  },
  K8sNodeDrainRequest: {
    type: "object",
    properties: {
      force: { type: "boolean", default: false, description: "Also evict pods no controller manages and pods with emptyDir data" },
      dryRun: { type: "boolean", default: false, description: "Only list what would be evicted" },
    },
  },
  K8sClusterWorkersRequest: {
    type: "object",
    description: "Either `add` or `remove`",
    properties: {
      add: {
        type: "array",
        items: {
          type: "object",
          required: ["ip", "vmid"],
          properties: {
            ip: { type: "string" }, vmid: { type: "integer" },
            cores: { type: "integer" }, memory: { type: "integer", description: "MiB" }, disk: { type: "integer", description: "GiB" },
            pveNode: { type: "string", description: "The Proxmox host of the new VM; absent: the cluster's main host" },
          },
        },
      },
      remove: { type: "array", items: { type: "string" }, description: "Names of the workers to remove" },
    },
  },
  K8sClusterUpgradeRequest: {
    type: "object",
    required: ["version"],
    properties: { version: { type: "string", description: "One of the candidates of GET .../upgrade (v1.37.2+k3s1, v1.37.2+rke2r1, 1.37.3)" } },
  },
  K8sProvisionCreateRequest: {
    type: "object",
    required: ["clusterName", "connectionId", "distro", "pveNode", "controlPlane"],
    description: "The fields of the deployment wizard. Distribution fields: talos (talosVersion, kubernetesVersion, schematicId), k3s (k3sVersion), rke2 (rke2Version), kubeadm (kubeadmVersion, cni, controlPlaneVIP); the last three also need osImageUrl, osImageChecksum and snippetDatastore.",
    properties: {
      clusterName: { type: "string" },
      connectionId: { type: "string" },
      distro: { type: "string", enum: ["talos", "k3s", "rke2", "kubeadm"] },
      pveNode: { type: "string", description: "The main host: the one of every node without its own pveNode, where the OS image is downloaded first" },
      imageDatastore: { type: "string" },
      imageDatastoreShared: { type: "boolean", description: "The image datastore is shared by the hosts: the image is downloaded once" },
      vmDatastore: { type: "string" },
      snippetDatastore: { type: "string" },
      bridge: { type: "string" },
      vlan: { type: "integer" },
      gateway: { type: "string" },
      subnetPrefix: { type: "integer" },
      dns: { type: "array", items: { type: "string" } },
      podCIDR: { type: "string" },
      serviceCIDR: { type: "string" },
      controlPlane: { type: "array", items: NODE_SPEC, description: "1 or an odd number of nodes" },
      workers: { type: "array", items: NODE_SPEC },
      cpCores: { type: "integer" }, cpMemory: { type: "integer" }, cpDisk: { type: "integer" },
      workerCores: { type: "integer" }, workerMemory: { type: "integer" }, workerDisk: { type: "integer" },
    },
    additionalProperties: true,
  },
}

export const K8S_RESPONSE_SCHEMAS: Record<string, Record<string, unknown>> = {
  K8sClusterListResponse: { type: "object", properties: { clusters: { type: "array", items: CLUSTER } } },
  K8sClusterResponse: {
    type: "object",
    properties: {
      cluster: CLUSTER,
      health: {
        type: "object",
        description: "With refresh=1 only",
        properties: {
          state: { type: "string", enum: ["healthy", "degraded", "unreachable", "unknown"] },
          version: { type: "string" }, nodesReady: { type: "integer" }, nodesTotal: { type: "integer" },
        },
        additionalProperties: true,
      },
    },
  },
  K8sResourcesResponse: {
    type: "object",
    properties: {
      items: { type: "array", items: ITEM, description: "Without name" },
      truncated: { type: "boolean" },
      detail: { type: ["object", "null"], additionalProperties: true, description: "With name: the resource in full" },
    },
  },
  K8sEventsResponse: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: { type: "string" }, reason: { type: "string" }, message: { type: "string" },
            namespace: { type: "string" }, involvedKind: { type: "string" }, involvedName: { type: "string" },
            count: { type: "integer" }, lastSeen: { type: "string", format: "date-time" },
          },
          additionalProperties: true,
        },
      },
    },
  },
  K8sWorkersResponse: {
    type: "object",
    properties: {
      status: { type: "string", description: "completed, or scaling while a worker change or an upgrade runs" },
      phase: { type: "string", description: "workers or upgrade while one runs" },
      progress: { type: "integer" },
      error: { type: ["string", "null"], description: "Why the last change or upgrade stopped" },
      layout: LAYOUT,
      upgrade: {
        type: ["object", "null"],
        description: "The last upgrade of the deployment (running, failed or done), node by node; null for another operation",
        properties: {
          from: { type: ["string", "null"] },
          target: { type: ["string", "null"] },
          startedAt: { type: "string", format: "date-time" },
          endedAt: { type: ["string", "null"], format: "date-time" },
          current: { type: ["string", "null"], description: "The node being upgraded" },
          nodes: {
            type: "array",
            description: "In the upgrade's order; empty for Talos",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                role: { type: "string", enum: ["control-plane", "worker"] },
                step: { type: "string", enum: ["waiting", "cordoning", "draining", "installing", "done", "skipped", "failed"] },
                at: { type: ["string", "null"], format: "date-time" },
              },
            },
          },
          lines: {
            type: "array",
            items: { type: "object", properties: { level: { type: "string" }, message: { type: "string" }, createdAt: { type: "string", format: "date-time" } } },
          },
        },
      },
    },
  },
  K8sUpgradeOptionsResponse: {
    type: "object",
    properties: {
      current: { type: ["string", "null"] },
      candidates: { type: ["array", "null"], items: { type: "string" }, description: "Newest first; null when the releases cannot be read" },
      path: { type: "array", items: { type: "string" }, description: "The newest release of each minor version up to the newest, when it is further than one upgrade" },
      talosLimit: {
        type: ["object", "null"],
        properties: { talos: { type: "string" }, maxMinor: { type: "integer" } },
        description: "Talos: newer Kubernetes releases need a newer Talos",
      },
    },
  },
  K8sOkResponse: { type: "object", additionalProperties: true },
  K8sDrainResponse: {
    type: "object",
    properties: {
      cordoned: { type: "boolean" }, evicted: { type: "integer" }, skipped: { type: "integer" },
      remaining: { type: "array", items: { type: "object", additionalProperties: true } },
      blockedByPdb: { type: "array", items: { type: "object", additionalProperties: true } },
      evictionFailures: { type: "array", items: { type: "object", additionalProperties: true } },
    },
    additionalProperties: true,
  },
  K8sAcceptedResponse: ACCEPTED,
  K8sProvisionStartedResponse: {
    type: "object",
    properties: { runId: { type: "string" }, status: { type: "string" } },
  },
  K8sProvisionRunResponse: {
    type: "object",
    properties: {
      run: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string", enum: ["pending", "running", "completed", "failed", "scaling", "destroying", "destroyed"] },
          phase: { type: "string" }, progress: { type: "integer" }, error: { type: "string" },
          distro: { type: "string" }, clusterName: { type: "string" }, connectionId: { type: "string" },
          layout: LAYOUT,
        },
      },
      outputs: {
        type: "object",
        description: "Once completed: the nodes. Never a kubeconfig nor a talosconfig for a token.",
        properties: { nodes: { type: "array", items: { type: "object", properties: { name: { type: "string" }, role: { type: "string" }, vmid: { type: "integer" }, ip: { type: "string" } } } } },
      },
    },
  },
  K8sProvisionLogsResponse: {
    type: "object",
    properties: {
      logs: {
        type: "array",
        items: { type: "object", properties: { level: { type: "string" }, message: { type: "string" }, createdAt: { type: "string", format: "date-time" } } },
      },
    },
  },
  K8sRegistryListResponse: { type: "object", properties: { registries: { type: "array", items: REGISTRY } } },
  K8sRegistryResponse: { type: "object", properties: { registry: REGISTRY } },
  K8sRegistryRepositoriesResponse: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Path on the registry host, as image references name it" },
            ref: { type: "string", description: "What GET .../tags takes" },
            tagCount: { type: "integer" },
            updatedAt: { type: "string", format: "date-time" },
          },
        },
      },
      truncated: { type: "boolean" },
    },
  },
  K8sRegistryTagsResponse: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string" }, digest: { type: "string" }, size: { type: "integer" }, updatedAt: { type: "string", format: "date-time" } },
        },
      },
      truncated: { type: "boolean" },
    },
  },
  K8sRegistryUsageResponse: {
    type: "object",
    properties: {
      uses: {
        type: "object",
        description: "By repository path",
        additionalProperties: {
          type: "array",
          items: {
            type: "object",
            properties: {
              clusterId: { type: "string" }, clusterName: { type: "string" },
              kind: { type: "string", enum: ["deployment", "statefulset", "daemonset", "cronjob", "job"] },
              namespace: { type: "string" }, name: { type: "string" }, container: { type: "string" },
              image: { type: "string" }, tag: { type: "string" }, digest: { type: "string" },
            },
          },
        },
      },
      clusters: {
        type: "array",
        items: {
          type: "object",
          properties: { clusterId: { type: "string" }, clusterName: { type: "string" }, ok: { type: "boolean" }, truncated: { type: "boolean" }, error: { type: "string" } },
        },
      },
      readAt: { type: "string", format: "date-time" },
    },
  },
  K8sManifestApplyResponse: {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            apiVersion: { type: "string" }, kind: { type: "string" }, namespace: { type: "string" }, name: { type: "string" },
            action: { type: "string", enum: ["create", "update", "unchanged", "failed"] },
            before: { type: "string", description: "dry run: the object's YAML before" },
            after: { type: "string", description: "dry run: the object's YAML after" },
            error: { type: "string" }, message: { type: "string" },
          },
        },
      },
    },
  },
  K8sCustomResourcesResponse: {
    type: "object",
    properties: {
      crds: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" }, group: { type: "string" }, version: { type: "string" }, kind: { type: "string" }, plural: { type: "string" },
            scope: { type: "string", enum: ["namespaced", "cluster"] },
            columns: { type: "array", items: { type: "object", properties: { name: { type: "string" }, type: { type: "string" }, jsonPath: { type: "string" } } } },
            count: { type: ["integer", "null"], description: "Objects of this kind; null when they cannot be read" },
          },
        },
      },
      truncated: { type: "boolean" },
    },
  },
  K8sNamespaceCreateResponse: {
    type: "object",
    properties: {
      name: { type: "string" },
      quotaError: { type: ["string", "null"], description: "Why the quota could not be written; the namespace exists" },
    },
  },
  K8sNamespaceResponse: {
    type: "object",
    properties: {
      name: { type: "string" },
      phase: { type: "string" },
      labels: { type: "object", additionalProperties: { type: "string" } },
      annotations: { type: "object", additionalProperties: { type: "string" } },
      reserved: { type: "object", additionalProperties: { type: "string" }, description: "Labels and annotations of Kubernetes and its tools, kept as they are" },
      podSecurity: { type: ["string", "null"] },
      quota: { type: ["object", "null"], properties: { cpu: { type: ["string", "null"] }, memory: { type: ["string", "null"] }, pods: { type: ["integer", "null"] } } },
      otherQuotas: { type: "array", items: { type: "string" } },
      contents: {
        type: ["object", "null"],
        description: "null when a count could not be read",
        properties: {
          pods: { type: "integer" }, podsRunning: { type: "integer" }, deployments: { type: "integer" }, statefulsets: { type: "integer" },
          daemonsets: { type: "integer" }, services: { type: "integer" }, volumes: { type: "integer" }, truncated: { type: "boolean" },
        },
      },
      helmReleases: { type: "array", items: { type: "string" } },
      gitops: { type: ["string", "null"], enum: ["argocd", "flux", null] },
      brick: { type: ["string", "null"], description: "The ProxCenter brick installed in it (csi, metallb)" },
      protected: { type: "boolean", description: "One of Kubernetes' own namespaces: not deleted" },
    },
  },
  K8sPullSecretResponse: {
    type: "object",
    properties: { created: { type: "boolean" }, serviceAccountUpdated: { type: "boolean" } },
  },
  K8sPullSecretDeleteResponse: {
    type: "object",
    properties: { serviceAccounts: { type: "array", items: { type: "string" }, description: "Service accounts the secret was removed from" } },
  },
  K8sRegistryPullSecretsResponse: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            clusterId: { type: "string" }, clusterName: { type: "string" }, namespace: { type: "string" }, name: { type: "string" },
            serviceAccounts: { type: "array", items: { type: "string" }, description: "Service accounts of its namespace that list it" },
            createdAt: { type: "string", format: "date-time", nullable: true },
            current: { type: "boolean", description: "The secret holds the registry's current user and secret" },
          },
        },
      },
      clusters: {
        type: "array",
        items: {
          type: "object",
          properties: { clusterId: { type: "string" }, clusterName: { type: "string" }, ok: { type: "boolean" }, truncated: { type: "boolean" }, error: { type: "string" } },
        },
      },
    },
  },
  K8sHelmReleasesResponse: {
    type: "object",
    properties: {
      releases: { type: "array", items: { ...HELM_REVISION, properties: { ...HELM_REVISION.properties, namespace: { type: "string" }, name: { type: "string" }, revisions: { type: "integer" }, pending: { type: "boolean" } } } },
      truncated: { type: "boolean" },
    },
  },
  K8sHelmCatalogSearchResponse: {
    type: "object",
    properties: { packages: { type: "array", items: HELM_CATALOG_PACKAGE }, total: { type: "integer", description: "Charts matching, all pages together" } },
  },
  K8sHelmCatalogPackageResponse: {
    type: "object",
    properties: {
      ...HELM_CATALOG_PACKAGE.properties,
      readme: { type: "string" },
      kubeVersion: { type: "string", description: "The kube version constraint of the chart" },
      versions: { type: "array", items: { type: "object", properties: { version: { type: "string" }, appVersion: { type: "string" }, ts: { type: "integer", description: "Unix time of the release" }, prerelease: { type: "boolean" } } } },
      images: { type: "array", items: { type: "string" } },
    },
  },
  K8sHelmChartInfoResponse: {
    type: "object",
    properties: {
      name: { type: "string" },
      version: { type: "string" },
      appVersion: { type: "string" },
      kubeVersion: { type: "string" },
      dependencies: { type: "array", items: { type: "object", properties: { name: { type: "string" }, version: { type: "string" }, repository: { type: "string" } } } },
      values: { type: "string", description: "The default values.yaml, empty when the chart has none" },
      schema: { type: "string", description: "The values JSON schema, empty when the chart has none" },
      digest: { type: "string", description: "SHA-256 of the archive" },
    },
  },
  K8sGitOpsListResponse: {
    type: "object",
    properties: {
      argocd: { type: "boolean", description: "Argo CD custom resources are served" },
      flux: { type: "boolean", description: "Flux custom resources are served" },
      rows: { type: "array", items: GITOPS_ROW },
      truncated: { type: "boolean" },
      failed: { type: "array", items: { type: "object", properties: { kind: { type: "string" }, errorCode: { type: "string" } } } },
    },
  },
  K8sGitOpsObjectResponse: {
    type: "object",
    properties: {
      row: GITOPS_ROW,
      conditions: {
        type: "array",
        items: { type: "object", properties: { type: { type: "string" }, status: { type: "string" }, reason: { type: "string" }, message: { type: "string" }, at: { type: "string", format: "date-time" } } },
      },
      resources: {
        type: "array",
        items: { type: "object", properties: { kind: { type: "string" }, namespace: { type: "string" }, name: { type: "string" }, sync: { type: "string" }, health: { type: "string" } } },
      },
      history: {
        type: "array",
        items: { type: "object", properties: { revision: { type: "string" }, at: { type: "string", format: "date-time" }, by: { type: "string" }, status: { type: "string" } } },
      },
      lastHandledReconcileAt: { type: "string", description: "Flux: the last reconcile request handled" },
      sourceRepos: { type: "array", items: { type: "string" }, description: "AppProject only" },
      destinations: { type: "array", items: { type: "string" }, description: "AppProject only" },
    },
  },
  K8sGitOpsActionResponse: {
    type: "object",
    properties: { requestedAt: { type: "string", format: "date-time", description: "Flux: the reconcile request, to compare with lastHandledReconcileAt" } },
  },
  K8sIntegrationsResponse: { type: "object", properties: { trivy: { type: "boolean", description: "Trivy Operator is installed" }, opencost: { type: "boolean", description: "OpenCost is installed" }, hubble: { type: "boolean", description: "Hubble Relay is installed" }, istio: { type: "boolean", description: "Istio is installed, with a Prometheus to read its metrics from" } } },
  K8sNodeVmsResponse: {
    type: "object",
    properties: {
      nodes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            node: { type: "string" },
            link: { type: "string", enum: ["recorded", "name", "none"] },
            connectionId: { type: "string" },
            connectionName: { type: "string" },
            pveNode: { type: "string" },
            vmid: { type: "integer" },
            type: { type: "string", enum: ["qemu", "lxc"] },
            reason: { type: "string", enum: ["ambiguous", "gone", "no_match", "no_visibility", "forbidden", "connection_unavailable"] },
          },
        },
      },
    },
  },
  K8sCertificatesResponse: {
    type: "object",
    properties: {
      certificates: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", enum: ["apiserver", "ca", "client"] },
            subject: { type: "string" },
            notAfter: { type: "string", format: "date-time" },
          },
        },
      },
      apiServerError: { type: "string", enum: ["unreachable", "blocked"] },
    },
  },
  K8sApplicationsResponse: {
    type: "object",
    properties: {
      applications: {
        type: "array",
        items: {
          type: "object",
          required: ["name", "source", "class", "health", "system", "ready", "desired", "envs", "versions", "instances", "workloadCounts"],
          properties: {
            name: { type: "string" },
            source: { type: "string", enum: ["argocd", "flux", "helm", "label", "ungrouped"] },
            class: { type: "string", enum: ["service", "worker", "job"] },
            health: { type: "string", enum: ["unhealthy", "degraded", "healthy", "idle"] },
            system: { type: "boolean", description: "Every instance runs in a system namespace" },
            ready: { type: "integer" },
            desired: { type: "integer" },
            envs: { type: "array", items: { type: "string" } },
            versions: { type: "array", items: { type: "string" } },
            workloadCounts: { type: "object", additionalProperties: { type: "integer" } },
            instances: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  namespace: { type: "string" },
                  env: { type: "string" },
                  health: { type: "string", enum: ["unhealthy", "degraded", "healthy", "idle"] },
                  ready: { type: "integer" },
                  desired: { type: "integer" },
                  versions: { type: "array", items: { type: "string" } },
                  sourceRef: { type: "object", properties: { tool: { type: "string", enum: ["argocd", "flux", "helm"] }, name: { type: "string" }, namespace: { type: "string" } } },
                  workloads: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["kind", "name", "namespace", "uid", "ready", "desired", "health"],
                      properties: {
                        kind: { type: "string", enum: ["deployment", "statefulset", "daemonset", "cronjob", "job"] },
                        name: { type: "string" },
                        namespace: { type: "string" },
                        uid: { type: "string" },
                        ready: { type: "integer" },
                        desired: { type: "integer" },
                        health: { type: "string", enum: ["unhealthy", "degraded", "healthy", "idle"] },
                        version: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      truncated: { type: "array", items: { type: "string" } },
    },
  },
  K8sVulnerabilitiesResponse: { type: "object", properties: { rows: { type: "array", items: VULN_ROW }, truncated: { type: "boolean" } } },
  K8sVulnerabilityReportResponse: {
    type: "object",
    properties: {
      ...VULN_ROW.properties,
      digest: { type: "string" },
      os: { type: "string" },
      scanner: { type: "string" },
      vulnerabilities: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            severity: { type: "string", enum: ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"] },
            package: { type: "string" },
            installed: { type: "string" },
            fixed: { type: "string" },
            title: { type: "string" },
            link: { type: "string" },
            score: { type: "number" },
          },
        },
      },
    },
  },
  K8sTrafficResponse: {
    type: "object",
    properties: {
      sources: { type: "array", items: { type: "string", enum: ["hubble", "istio"] }, description: "Where the graph comes from" },
      failed: { type: "array", items: { type: "string", enum: ["hubble", "istio"] }, description: "Sources that could not be read this time" },
      window: { type: "string", enum: ["15m", "1h", "24h"], description: "Istio's window, when Istio is a source" },
      flows: { type: "integer", description: "Flows read from Hubble" },
      since: { type: "integer", description: "Oldest flow, Unix milliseconds" },
      until: { type: "integer", description: "Latest flow, Unix milliseconds" },
      replies: { type: "integer", description: "Reply flows, not counted on the edges" },
      unattributed: { type: "integer", description: "Drops Hubble attributes to no endpoint (non-IP frames)" },
      lost: { type: "integer", description: "Events Hubble lost" },
      truncated: { type: "boolean", description: "More pairs than kept (the 300 busiest are)" },
      coverage: { type: "boolean", description: "The network policies were read: each pair says whether a rule covers it" },
      nodes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            kind: { type: "string", enum: ["workload", "pod", "world", "identity"] },
            name: { type: "string" },
            namespace: { type: "string" },
            workloadKind: { type: "string" },
            identity: { type: "string" },
            system: { type: "boolean", description: "kube-system or a Cilium identity other than world" },
            isolation: {
              type: "object",
              description: "The policies isolating a workload or pod (NetworkPolicy, CiliumNetworkPolicy, CiliumClusterwideNetworkPolicy), per direction",
              properties: { ingress: { type: "array", items: { type: "string" } }, egress: { type: "array", items: { type: "string" } } },
            },
          },
        },
      },
      edges: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            source: { type: "string" },
            target: { type: "string" },
            kind: { type: "string", enum: ["allowed", "unprotected", "blocked", "unknown"], description: "allowed: a policy isolates one end; unprotected: nothing filters it; blocked: every flow dropped; unknown: policies unreadable" },
            flows: { type: "integer" },
            dropped: { type: "integer" },
            ports: { type: "array", items: { type: "object", properties: { protocol: { type: "string" }, port: { type: "integer" }, flows: { type: "integer" }, dropped: { type: "integer" } } } },
            dropReasons: { type: "array", items: { type: "object", properties: { reason: { type: "string" }, count: { type: "integer" } } } },
            deniedBy: { type: "array", items: { type: "string" } },
            remotes: { type: "array", items: { type: "string" }, description: "Addresses reached outside the cluster" },
            services: { type: "array", items: { type: "string" } },
            http: { type: "object", properties: { requests: { type: "integer" }, errors: { type: "integer" } } },
            mesh: {
              type: "object",
              description: "What Istio measured on the pair over the window",
              properties: {
                protocol: { type: "string", description: "http, grpc or tcp" },
                requests: { type: "integer" },
                errors: { type: "integer", description: "5xx answers and failed gRPC calls" },
                mtls: { type: "integer", description: "Requests and connections sent over mutual TLS" },
                connections: { type: "integer", description: "TCP connections opened" },
                p95Ms: { type: "number", description: "95th percentile latency, milliseconds" },
              },
            },
            lastSeen: { type: "integer", description: "Unix milliseconds" },
          },
        },
      },
    },
  },
  K8sTrafficPolicyResponse: {
    type: "object",
    properties: {
      namespace: { type: "string" },
      workload: { type: "string" },
      name: { type: "string", description: "pxc-<workload>-ingress" },
      policy: { type: "object", description: "The NetworkPolicy (networking.k8s.io/v1)" },
      allowed: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, namespace: { type: "string" }, ports: { type: "array", items: { type: "string" }, description: "Empty: every port (only Istio saw the pair)" } } } },
      skipped: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, reason: { type: "string", enum: ["identity", "noSelector", "unmeshed", "names", "icmp"] } } } },
      since: { type: "integer" },
      until: { type: "integer" },
      window: { type: "string" },
    },
  },
  K8sTrafficPolicyApplied: {
    type: "object",
    properties: { name: { type: "string" }, replaced: { type: "boolean" }, policy: { type: "object" } },
  },
  K8sCostsResponse: {
    type: "object",
    properties: {
      window: { type: "string", enum: ["24h", "7d", "30d"] },
      aggregate: { type: "string", enum: ["namespace", "controller", "node"] },
      start: { type: "string", format: "date-time" },
      end: { type: "string", format: "date-time" },
      total: { type: "number" },
      pricing: {
        type: "object",
        properties: {
          source: { type: "string", enum: ["default", "custom", "proxcenter"] },
          currency: { type: "string", description: "With ProxCenter prices only" },
          cpu: { type: "number", description: "Per vCPU hour" },
          ram: { type: "number", description: "Per GiB of RAM hour" },
          storage: { type: "number", description: "Per GiB of disk hour" },
          description: { type: "string" },
        },
      },
      rows: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            special: { type: "string", enum: ["idle", "unmounted", "unallocated"] },
            kind: { type: "string" },
            namespace: { type: "string" },
            cpuCost: { type: "number" },
            ramCost: { type: "number" },
            pvCost: { type: "number" },
            networkCost: { type: "number" },
            gpuCost: { type: "number" },
            totalCost: { type: "number" },
            cpuEfficiency: { type: "number" },
            ramEfficiency: { type: "number" },
            totalEfficiency: { type: "number" },
            cpuCoresAvg: { type: "number" },
            ramBytesAvg: { type: "number" },
          },
        },
      },
    },
  },
  K8sCostRatesSaved: { type: "object", properties: { rates: COST_RATES } },
  K8sCostRatesResponse: {
    type: "object",
    properties: {
      rates: { ...COST_RATES, nullable: true },
      capacity: {
        type: "object",
        nullable: true,
        properties: { hosts: { type: "integer" }, vcpus: { type: "integer" }, ramGib: { type: "integer" } },
      },
    },
  },
  K8sHelmHistoryResponse: {
    type: "object",
    properties: {
      revisions: { type: "array", items: HELM_REVISION },
      fluxOwner: { type: "string", description: "Name of the Flux HelmRelease that carries the release, when there is one" },
    },
  },
  K8sHelmRevisionResponse: {
    type: "object",
    properties: {
      ...HELM_REVISION.properties,
      namespace: { type: "string" },
      name: { type: "string" },
      notes: { type: "string" },
      values: { type: "string", description: "User-supplied values, YAML" },
      computedValues: { type: "string", description: "Chart defaults merged with the user-supplied values, YAML" },
      manifest: { type: "string", nullable: true, description: "Rendered manifest, YAML" },
      hooks: {
        type: "array",
        items: { type: "object", properties: { name: { type: "string" }, kind: { type: "string" }, events: { type: "array", items: { type: "string" } } } },
      },
    },
  },
  K8sHelmOperationResponse: {
    type: "object",
    properties: {
      id: { type: "string" },
      kind: { type: "string", enum: ["rollback", "uninstall", "install", "upgrade"] },
      clusterId: { type: "string" },
      namespace: { type: "string" },
      release: { type: "string" },
      revision: { type: "integer" },
      keepHistory: { type: "boolean" },
      chart: { type: "string", description: "The chart an install or an upgrade puts in place" },
      version: { type: "string", description: "The chart version an install or an upgrade puts in place" },
      status: { type: "string", enum: ["running", "succeeded", "failed"] },
      error: { type: "string" },
      startedAt: { type: "string", format: "date-time" },
      finishedAt: { type: "string", format: "date-time" },
    },
  },
  K8sHelmReleaseSourceResponse: {
    type: "object",
    properties: {
      source: { type: "object", nullable: true, description: "null when ProxCenter did not install the release, or when the chart it recorded is not the one the newest revision runs", properties: { type: { type: "string", enum: ["artifacthub"] }, repo: { type: "string" }, chart: { type: "string" } } },
      values: { type: "string", description: "User-supplied values of the newest revision, YAML, secrets masked; empty when none" },
    },
  },
  K8sHelmReleaseProxmoxResponse: {
    type: "object",
    properties: {
      volumes: { type: "array", items: { type: "object", properties: { claim: { type: "string" }, size: { type: "string" }, storage: { type: "string", description: "The Proxmox storage" }, volume: { type: "string", description: "The Proxmox disk" }, zone: { type: "string", description: "The Proxmox node the disk is on" } } } },
      addresses: { type: "array", items: { type: "object", properties: { service: { type: "string" }, ip: { type: "string", nullable: true }, ports: { type: "string", description: "e.g. 80/TCP, 443/TCP" } } } },
      csi: { type: "string", enum: ["proxcenter", "foreign", "absent"] },
      metallb: { type: "string", enum: ["proxcenter", "foreign", "absent"] },
      defaultStorageClass: { type: "string", nullable: true },
    },
  },
  K8sHelmReleaseProgressResponse: {
    type: "object",
    properties: {
      pods: { type: "array", items: { type: "object", properties: { name: { type: "string" }, phase: { type: "string" }, ready: { type: "integer", description: "Containers ready" }, total: { type: "integer", description: "Containers of the pod" }, reason: { type: "string", nullable: true, description: "Why the first container not ready waits, e.g. ContainerCreating, ImagePullBackOff, CrashLoopBackOff, or why the pod is not scheduled" } } } },
      volumes: { type: "array", items: { type: "object", properties: { name: { type: "string" }, size: { type: "string", nullable: true }, storageClass: { type: "string", nullable: true }, phase: { type: "string", description: "Pending, Bound or Lost" } } } },
      events: { type: "array", maxItems: 8, items: { type: "object", properties: { time: { type: "string", format: "date-time", nullable: true }, type: { type: "string", enum: ["Normal", "Warning"] }, reason: { type: "string" }, message: { type: "string" } } } },
      unread: { type: "array", description: "The parts the cluster refused or did not answer in time, served empty", items: { type: "string", enum: ["pods", "volumes", "events", "manifest"] } },
    },
  },
  K8sRegisterResponse: {
    type: "object",
    properties: { clusterId: { type: "string" }, alreadyRegistered: { type: "boolean" } },
  },
}
