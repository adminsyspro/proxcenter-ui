// The system roles a project member is given, most to least: the RBAC
// assignments scoped `k8s_project` that the projects view writes.

export const K8S_PROJECT_ROLES = ['role_k8s_project_owner', 'role_k8s_project_member', 'role_k8s_project_viewer'] as const
export type K8sProjectRole = (typeof K8S_PROJECT_ROLES)[number]
