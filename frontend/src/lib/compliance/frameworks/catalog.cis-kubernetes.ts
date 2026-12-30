import type { FrameworkControl } from './types'

// CIS Kubernetes Benchmark, section 5 (Policies): the recommendations an
// audit of the API can judge. Identifiers and short paraphrased titles only;
// the benchmark text is copyright Center for Internet Security. Sections 1 to
// 4 (control plane, etcd and node configuration files) need access to the
// nodes and are not part of this catalog.
const RBAC = 'RBAC and service accounts'
const PSS = 'Pod security standards'
const NET = 'Network policies and CNI'
const SECRETS = 'Secrets management'
const ADMISSION = 'Extensible admission control'
const GENERAL = 'General policies'

export const CIS_KUBERNETES_CONTROLS: FrameworkControl[] = [
  { id: '5.1.1', title: 'Use the cluster-admin role only where required', family: RBAC },
  { id: '5.1.2', title: 'Limit access to secrets', family: RBAC },
  { id: '5.1.3', title: 'Limit wildcards in Roles and ClusterRoles', family: RBAC },
  { id: '5.1.4', title: 'Limit the right to create pods', family: RBAC },
  { id: '5.1.5', title: 'Do not actively use default service accounts', family: RBAC },
  { id: '5.1.6', title: 'Mount service account tokens only where necessary', family: RBAC },
  { id: '5.1.7', title: 'Avoid the system:masters group', family: RBAC },
  { id: '5.1.8', title: 'Limit the bind, impersonate and escalate permissions', family: RBAC },
  { id: '5.1.9', title: 'Limit the right to create persistent volumes', family: RBAC },
  { id: '5.1.10', title: 'Limit access to the proxy subresource of nodes', family: RBAC },
  { id: '5.1.11', title: 'Limit access to the approval of certificate signing requests', family: RBAC },
  { id: '5.1.12', title: 'Limit access to webhook configurations', family: RBAC },
  { id: '5.1.13', title: 'Limit the right to create service account tokens', family: RBAC },
  { id: '5.2.1', title: 'Have at least one active policy control mechanism', family: PSS },
  { id: '5.2.2', title: 'Limit privileged containers', family: PSS },
  { id: '5.2.3', title: 'Limit containers sharing the host PID namespace', family: PSS },
  { id: '5.2.4', title: 'Limit containers sharing the host IPC namespace', family: PSS },
  { id: '5.2.5', title: 'Limit containers sharing the host network namespace', family: PSS },
  { id: '5.2.6', title: 'Limit containers allowing privilege escalation', family: PSS },
  { id: '5.2.7', title: 'Limit root containers', family: PSS },
  { id: '5.2.8', title: 'Limit containers with the NET_RAW capability', family: PSS },
  { id: '5.2.9', title: 'Limit containers with added capabilities', family: PSS },
  { id: '5.2.10', title: 'Limit containers with capabilities assigned', family: PSS },
  { id: '5.2.11', title: 'Limit Windows HostProcess containers', family: PSS },
  { id: '5.2.12', title: 'Limit hostPath volumes', family: PSS },
  { id: '5.2.13', title: 'Limit containers using host ports', family: PSS },
  { id: '5.3.1', title: 'Use a CNI that supports NetworkPolicies', family: NET },
  { id: '5.3.2', title: 'Define NetworkPolicies in every namespace', family: NET },
  { id: '5.4.1', title: 'Prefer secrets as files over environment variables', family: SECRETS },
  { id: '5.4.2', title: 'Consider external secret storage', family: SECRETS },
  { id: '5.5.1', title: 'Configure image provenance', family: ADMISSION },
  { id: '5.7.1', title: 'Set administrative boundaries with namespaces', family: GENERAL },
  { id: '5.7.2', title: 'Set a seccomp profile on pods', family: GENERAL },
  { id: '5.7.3', title: 'Apply a security context to pods and containers', family: GENERAL },
  { id: '5.7.4', title: 'Do not use the default namespace', family: GENERAL },
]
