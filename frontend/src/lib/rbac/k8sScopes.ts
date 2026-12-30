// The scope types of the Kubernetes assignments, apart so that modules reading
// them do not load the whole RBAC module.

/** Scope of an assignment on one Kubernetes cluster; its target is the cluster id. */
export const K8S_CLUSTER_SCOPE = "k8s_cluster"
/** Scope of an assignment on one Kubernetes project (namespaces of a cluster); its target is the project id. */
export const K8S_PROJECT_SCOPE = "k8s_project"
