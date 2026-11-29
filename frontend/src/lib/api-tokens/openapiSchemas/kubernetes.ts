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
  K8sHelmUninstallRequest: {
    type: "object",
    properties: { keepHistory: { type: "boolean", default: false, description: "Keep the release history, marked uninstalled" } },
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
      pveNode: { type: "string" },
      imageDatastore: { type: "string" },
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
  K8sPullSecretResponse: {
    type: "object",
    properties: { created: { type: "boolean" }, serviceAccountUpdated: { type: "boolean" } },
  },
  K8sHelmReleasesResponse: {
    type: "object",
    properties: {
      releases: { type: "array", items: { ...HELM_REVISION, properties: { ...HELM_REVISION.properties, namespace: { type: "string" }, name: { type: "string" }, revisions: { type: "integer" }, pending: { type: "boolean" } } } },
      truncated: { type: "boolean" },
    },
  },
  K8sHelmHistoryResponse: { type: "object", properties: { revisions: { type: "array", items: HELM_REVISION } } },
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
      kind: { type: "string", enum: ["rollback", "uninstall"] },
      clusterId: { type: "string" },
      namespace: { type: "string" },
      release: { type: "string" },
      revision: { type: "integer" },
      keepHistory: { type: "boolean" },
      status: { type: "string", enum: ["running", "succeeded", "failed"] },
      error: { type: "string" },
      startedAt: { type: "string", format: "date-time" },
      finishedAt: { type: "string", format: "date-time" },
    },
  },
  K8sRegisterResponse: {
    type: "object",
    properties: { clusterId: { type: "string" }, alreadyRegistered: { type: "boolean" } },
  },
}
