import { describe, it, expect } from 'vitest'
import { runK8sAudit, K8S_CHECK_IDS, MAX_FINDINGS, DANGEROUS_CAPABILITIES } from './checks'
import { CHECK_REFERENCES } from './references'
import type { ClusterInventory, AuditWorkload } from './inventory'

const hardened = {
  automountServiceAccountToken: false,
  securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } },
  containers: [{
    name: 'app', image: 'registry.lab/app:1.2.3',
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'], add: ['NET_BIND_SERVICE'] } },
    resources: { limits: { cpu: '500m', memory: '256Mi' } },
    livenessProbe: {}, env: [{ name: 'MODE', value: 'prod' }],
  }],
}
const wl = (over: Partial<AuditWorkload> = {}, spec: any = hardened): AuditWorkload => ({ kind: 'Deployment', namespace: 'shop', name: 'web', spec, ...over })
const inv = (over: Partial<ClusterInventory> = {}): ClusterInventory => ({
  workloads: [wl()],
  namespaces: [{ name: 'shop', labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } }, { name: 'kube-system', labels: {} }],
  networkPolicyNamespaces: ['shop'],
  serviceAccounts: [{ namespace: 'shop', name: 'default', automount: false }],
  roles: [{ kind: 'ClusterRole', name: 'cluster-admin', rules: [{ verbs: ['*'], resources: ['*'] }] }, { kind: 'ClusterRole', name: 'system:controller:x', rules: [{ verbs: ['*'], resources: ['*'] }] }],
  bindings: [{ kind: 'ClusterRoleBinding', name: 'cluster-admin', roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'Group', name: 'system:masters' }] }],
  truncated: [],
  nodeRestriction: { state: 'enabled', source: 'flags' },
  ...over,
})
const byId = (i: ClusterInventory) => Object.fromEntries(runK8sAudit(i).map(c => [c.id, c]))

describe('runK8sAudit', () => {
  it('passes a hardened workload in a guarded namespace, with full points', () => {
    const checks = runK8sAudit(inv())
    expect(checks.map(c => c.id)).toEqual(K8S_CHECK_IDS)
    for (const c of checks) {
      expect(c.status, c.id).toBe('pass')
      expect(c.earned).toBe(c.maxPoints)
    }
  })

  it('flags every weakness of a careless workload, per container', () => {
    const careless = { hostNetwork: true, hostPID: true, volumes: [{ name: 'root', hostPath: { path: '/' } }], containers: [
      { name: 'app', image: 'nginx', securityContext: { privileged: true, runAsUser: 0, capabilities: { add: ['CAP_SYS_ADMIN', 'chown'] } }, env: [{ name: 'PW', valueFrom: { secretKeyRef: { name: 's', key: 'k' } } }], envFrom: [{ secretRef: { name: 'all' } }] },
      { name: 'side', image: 'busybox:latest', resources: { limits: { cpu: '1' } } },
    ] }
    const r = byId(inv({ workloads: [wl({ namespace: 'default' }, careless)] }))
    expect(r.k8s_privileged_containers).toMatchObject({ status: 'fail', affected: 1, total: 1, earned: 0 })
    expect(r.k8s_host_namespaces.findings[0].detail).toBe('hostNetwork, hostPID')
    expect(r.k8s_host_path_volumes.findings[0].detail).toBe('/')
    expect(r.k8s_dangerous_capabilities.findings[0]).toMatchObject({ container: 'app', detail: 'SYS_ADMIN' })
    expect(r.k8s_run_as_root.findings.map(f => f.detail)).toEqual(['runAsUser: 0', 'runAsNonRoot not set'])
    expect(r.k8s_resource_limits.findings.map(f => f.detail)).toEqual(['cpu, memory', 'memory'])
    expect(r.k8s_image_tags.findings.map(f => f.detail)).toEqual(['nginx (no tag)', 'busybox:latest'])
    expect(r.k8s_secrets_in_env.findings[0].detail).toBe('PW, all (envFrom)')
    expect(r.k8s_default_namespace.status).toBe('warning')
    expect(r.k8s_health_probes.status).toBe('warning')
    expect(r.k8s_seccomp_profile.findings[0].detail).toBe('not set')
    expect(r.k8s_service_account_token.status).toBe('warning')
    expect(r.k8s_privilege_escalation.affected).toBe(1)
    expect(r.k8s_writable_root_filesystem.findings).toHaveLength(2)
  })

  it('earns in proportion to the compliant workloads', () => {
    const r = byId(inv({ workloads: [wl(), wl({ name: 'b' }), wl({ name: 'c' }), wl({ name: 'bad' }, { ...hardened, containers: [{ ...hardened.containers[0], securityContext: { privileged: true } }] })] }))
    expect(r.k8s_privileged_containers).toMatchObject({ affected: 1, total: 4, earned: 11, status: 'fail' })
  })

  it('leaves the system namespaces out, skips a check with nothing to judge', () => {
    const r = byId(inv({ workloads: [wl({ namespace: 'kube-system' }, { containers: [{ name: 'x', securityContext: { privileged: true } }] })] }))
    expect(r.k8s_privileged_containers.status).toBe('skip')
    // Nothing judged, nothing earned: shown 0 points, as a skipped Proxmox check (the score leaves it out).
    expect(r.k8s_privileged_containers.earned).toBe(0)
  })

  it('reads probes only on long-running workloads, digests as pinned images, pod-level settings for containers', () => {
    const job = wl({ kind: 'Job' }, { ...hardened, containers: [{ ...hardened.containers[0], livenessProbe: undefined, image: 'app@sha256:abc' }] })
    const r = byId(inv({ workloads: [job] }))
    expect(r.k8s_health_probes.status).toBe('skip')
    expect(r.k8s_image_tags.status).toBe('pass')
    const podLevel = { securityContext: { runAsNonRoot: true, seccompProfile: { type: 'Localhost' } }, automountServiceAccountToken: false, containers: [{ ...hardened.containers[0], securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true } }] }
    const r2 = byId(inv({ workloads: [wl({}, podLevel)] }))
    expect(r2.k8s_run_as_root.status).toBe('pass')
    expect(r2.k8s_seccomp_profile.status).toBe('pass')
  })

  it('takes the token setting from the service account, and spares a named one', () => {
    const noFlag = { ...hardened, automountServiceAccountToken: undefined }
    expect(byId(inv({ workloads: [wl({}, noFlag)] })).k8s_service_account_token.status).toBe('pass')
    expect(byId(inv({ workloads: [wl({}, noFlag)], serviceAccounts: [] })).k8s_service_account_token.status).toBe('warning')
    expect(byId(inv({ workloads: [wl({}, { ...noFlag, serviceAccountName: 'app' })], serviceAccounts: [] })).k8s_service_account_token.status).toBe('pass')
  })

  it('judges RBAC all or nothing, sparing the system and the built-in roles', () => {
    const r = byId(inv({
      roles: [{ kind: 'ClusterRole', name: 'ci-bot', rules: [{ verbs: ['*'], resources: ['pods'] }, { verbs: ['get'], resources: ['*'] }] }, { kind: 'Role', namespace: 'shop', name: 'fine', rules: [{ verbs: ['get'], resources: ['pods'] }] }],
      bindings: [
        { kind: 'ClusterRoleBinding', name: 'ci-admin', roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'ServiceAccount', name: 'ci', namespace: 'tools' }, { kind: 'User', name: 'bob' }] },
        { kind: 'RoleBinding', namespace: 'shop', name: 'local', roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'Group', name: 'devs' }] },
        { kind: 'ClusterRoleBinding', name: 'system:x', roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'User', name: 'k' }] },
      ],
    }))
    expect(r.k8s_rbac_wildcards).toMatchObject({ status: 'fail', earned: 0, affected: 1 })
    expect(r.k8s_rbac_wildcards.findings[0].detail).toBe('* on pods; get on *')
    expect(r.k8s_cluster_admin_bindings).toMatchObject({ status: 'fail', affected: 2 })
    expect(r.k8s_cluster_admin_bindings.findings.map(f => f.detail)).toEqual(['ServiceAccount tools/ci', 'User bob', 'Group devs'])
  })

  it('checks network policies and the enforced Pod Security level per namespace', () => {
    const r = byId(inv({ namespaces: [{ name: 'shop', labels: { 'pod-security.kubernetes.io/enforce': 'privileged' } }, { name: 'web', labels: {} }], networkPolicyNamespaces: ['shop'] }))
    expect(r.k8s_network_policies).toMatchObject({ affected: 1, total: 2, earned: 5 })
    expect(r.k8s_pod_security_admission.findings.map(f => f.detail)).toEqual(['privileged', 'not set'])
  })

  it('caps the findings, says when a list it reads was cut', () => {
    const many = Array.from({ length: MAX_FINDINGS + 5 }, (_, i) => wl({ name: `w${i}` }, { containers: [{ name: 'c', securityContext: { privileged: true } }] }))
    const r = byId(inv({ workloads: many, truncated: ['deployments'] }))
    expect(r.k8s_privileged_containers.findings).toHaveLength(MAX_FINDINGS)
    expect(r.k8s_privileged_containers.affected).toBe(MAX_FINDINGS + 5)
    expect(r.k8s_privileged_containers.incomplete).toBe(true)
    expect(r.k8s_network_policies.incomplete).toBeUndefined()
  })

  it('references every check, and only known capabilities count as dangerous', () => {
    expect(Object.keys(CHECK_REFERENCES).sort()).toEqual([...K8S_CHECK_IDS].sort())
    expect(DANGEROUS_CAPABILITIES.has('CHOWN')).toBe(false)
  })
})

describe('k8s_node_restriction', () => {
  const check = (nodeRestriction: ClusterInventory['nodeRestriction']) => runK8sAudit(inv({ nodeRestriction })).find(c => c.id === 'k8s_node_restriction')!

  it('passes when NodeRestriction is on, fails when it is off, naming the source', () => {
    expect(check({ state: 'enabled', source: 'flags' })).toMatchObject({ status: 'pass', earned: 10, maxPoints: 10, severity: 'high', category: 'cluster' })
    const failed = check({ state: 'disabled', source: 'probe' })
    expect(failed).toMatchObject({ status: 'fail', earned: 0, affected: 1 })
    expect(failed.findings).toEqual([{ kind: 'APIServer', name: 'kube-apiserver', detail: 'probe' }])
  })

  it('is not evaluated, with its reason, when the cluster could not tell', () => {
    expect(check({ state: 'unknown', reason: 'no_apiserver_pod' })).toMatchObject({ status: 'skip', reason: 'no_apiserver_pod', findings: [] })
    expect(check(undefined)).toMatchObject({ status: 'skip', reason: 'error' })
  })
})
