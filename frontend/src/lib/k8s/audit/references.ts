// Where each check comes from: the CIS Kubernetes Benchmark section and the
// NSA-CISA Kubernetes Hardening Guide topic. A check neither names is a
// common practice (immutable image tags, health probes).

export const CIS_KUBERNETES_URL = 'https://www.cisecurity.org/benchmark/kubernetes'
export const NSA_CISA_URL = 'https://media.defense.gov/2022/Aug/29/2003066362/-1/-1/0/CTR_KUBERNETES_HARDENING_GUIDANCE_1.2_20220829.PDF'

export type NsaTopic = 'podSecurity' | 'immutable' | 'resourcePolicies' | 'networkSeparation' | 'authorization' | 'secrets'

export interface CheckReference {
  /** CIS Kubernetes Benchmark recommendation, when the benchmark has one. */
  cis?: string
  nsa?: NsaTopic
}

export const CHECK_REFERENCES: Record<string, CheckReference> = {
  k8s_privileged_containers: { cis: '5.2.2', nsa: 'podSecurity' },
  k8s_host_namespaces: { cis: '5.2.3-5.2.5', nsa: 'podSecurity' },
  k8s_host_path_volumes: { cis: '5.2.12', nsa: 'podSecurity' },
  k8s_dangerous_capabilities: { cis: '5.2.8-5.2.9', nsa: 'podSecurity' },
  k8s_privilege_escalation: { cis: '5.2.6', nsa: 'podSecurity' },
  k8s_run_as_root: { cis: '5.2.7', nsa: 'podSecurity' },
  k8s_writable_root_filesystem: { nsa: 'immutable' },
  k8s_resource_limits: { nsa: 'resourcePolicies' },
  k8s_image_tags: {},
  k8s_seccomp_profile: { cis: '5.7.2', nsa: 'podSecurity' },
  k8s_service_account_token: { cis: '5.1.6', nsa: 'authorization' },
  k8s_default_namespace: { cis: '5.7.4', nsa: 'networkSeparation' },
  k8s_health_probes: {},
  k8s_secrets_in_env: { cis: '5.4.1', nsa: 'secrets' },
  k8s_cluster_admin_bindings: { cis: '5.1.1', nsa: 'authorization' },
  k8s_rbac_wildcards: { cis: '5.1.3', nsa: 'authorization' },
  k8s_network_policies: { cis: '5.3.2', nsa: 'networkSeparation' },
  k8s_pod_security_admission: { cis: '5.2.1', nsa: 'podSecurity' },
  // NodeRestriction sits in CIS section 1.2, which the CIS catalogue leaves out (sections 1 to 4).
  k8s_node_restriction: { nsa: 'authorization' },
}
