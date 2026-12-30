// The admission rules ProxCenter offers on a cluster where it installed
// Kyverno (1.20, `policies.kyverno.io/v1` ValidatingPolicy in CEL). Each rule
// is written as one ValidatingPolicy named `pxc-<rule>`, labelled as
// ProxCenter's, in Audit (reported) or Enforce (refused) mode. Pure: the
// settings a cluster keeps and the policies they make, nothing reaches a
// cluster from here.

/** The label every object ProxCenter writes carries, and the rule a policy implements. */
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
export const MANAGED_BY = 'proxcenter'
export const RULE_LABEL = 'proxcenter.io/policy-rule'
export const POLICY_PREFIX = 'pxc-'
export const POLICY_API = 'policies.kyverno.io/v1'
export const POLICY_GROUP = 'policies.kyverno.io'
export const POLICY_PLURAL = 'validatingpolicies'
const PROJECT_LABEL = 'proxcenter.io/project'

export const RULE_IDS = [
  'allowed-registries',
  'disallow-latest',
  'require-resources',
  'service-exposure',
  'disallow-default-namespace',
  'required-labels',
  'pod-security',
  'protect-proxcenter-objects',
] as const
export type RuleId = (typeof RULE_IDS)[number]
export const isRuleId = (v: unknown): v is RuleId => typeof v === 'string' && (RULE_IDS as readonly string[]).includes(v)

export type PolicyMode = 'Audit' | 'Enforce'
export type PodSecurityRuleLevel = 'baseline' | 'restricted'

export interface RuleParams {
  /** allowed-registries: hosts, or a host and a path (`registry.example.com/team`). */
  registries?: string[]
  /** require-resources: a CPU limit too (requests and the memory limit always). */
  cpuLimit?: boolean
  /** required-labels: the label keys a pod must carry. */
  labels?: string[]
  /** pod-security: the Pod Security Standards level. */
  level?: PodSecurityRuleLevel
}

export interface RuleSetting {
  enabled: boolean
  mode: PolicyMode
  params: RuleParams
  /** Namespaces the rule leaves alone, on top of the system ones. */
  excluded: string[]
}

export interface PolicySettings {
  rules: Record<RuleId, RuleSetting>
  /** Refuse a request Kyverno could not judge (its admission controller down): only with 3 replicas. */
  failClosed: boolean
}

/** What a rule takes from outside its settings. */
export interface PolicyContext {
  /** The Service exposures project members may ask for (the cluster's setting, lot D). */
  exposure: { nodePort: boolean; loadBalancer: boolean }
  /** The user ProxCenter's credential is in the cluster: its own writes are never held back. */
  proxcenterUser: string | null
  /** Namespaces no rule touches: Kubernetes' own, Kyverno's, ProxCenter's bricks. */
  systemNamespaces: readonly string[]
}

/** The rules whose parameters an administrator edits, and which take namespace exclusions. */
export const RULE_PARAMS: Record<RuleId, (keyof RuleParams)[]> = {
  'allowed-registries': ['registries'],
  'disallow-latest': [],
  'require-resources': ['cpuLimit'],
  'service-exposure': [],
  'disallow-default-namespace': [],
  'required-labels': ['labels'],
  'pod-security': ['level'],
  'protect-proxcenter-objects': [],
}
/** Rules bound to fixed namespaces: no exclusion list. */
export const RULE_WITHOUT_EXCLUSIONS: ReadonlySet<RuleId> = new Set(['disallow-default-namespace'])
/** Rules judged at admission only: who writes matters, a background scan cannot tell. */
const ADMISSION_ONLY: ReadonlySet<RuleId> = new Set(['protect-proxcenter-objects'])
/** Rules whose policy exempts ProxCenter's own credential. */
const PROXCENTER_EXEMPT: ReadonlySet<RuleId> = new Set(['service-exposure', 'protect-proxcenter-objects'])

/** The compliance checks a rule in Enforce keeps from failing again: shown on the audit. */
export const CHECK_OF_RULE: Partial<Record<RuleId, string>> = {
  'require-resources': 'k8s_resource_limits',
  'disallow-latest': 'k8s_image_tags',
}

/** The objects ProxCenter writes in a project's namespaces (quota, default requests, network isolation). */
export const PROTECTED_OBJECT_NAMES = ['proxcenter-quota', 'proxcenter-defaults', 'proxcenter-project-isolation'] as const

/**
 * Kubernetes' controllers that remove a namespace's objects when it goes:
 * their own accounts, or the controller manager's when it runs without them.
 */
const SYSTEM_DELETERS = ['system:serviceaccount:kube-system:namespace-controller', 'system:serviceaccount:kube-system:generic-garbage-collector', 'system:kube-controller-manager']

export const policyName = (id: RuleId) => `${POLICY_PREFIX}${id}`
export const ruleOfPolicy = (name: string): RuleId | null => {
  const id = name.startsWith(POLICY_PREFIX) ? name.slice(POLICY_PREFIX.length) : ''
  return isRuleId(id) ? id : null
}

export function defaultSettings(): PolicySettings {
  const off = (params: RuleParams = {}): RuleSetting => ({ enabled: false, mode: 'Audit', params, excluded: [] })
  return {
    rules: {
      'allowed-registries': off({ registries: [] }),
      'disallow-latest': off(),
      'require-resources': off({ cpuLimit: false }),
      'service-exposure': off(),
      'disallow-default-namespace': off(),
      'required-labels': off({ labels: [] }),
      'pod-security': off({ level: 'baseline' }),
      'protect-proxcenter-objects': off(),
    },
    failClosed: false,
  }
}

// ---- Input checks (a route and the dialog share them) ----

const MAX_LIST = 20
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
/** A registry host (with its port) and an optional path, no scheme, no tag. */
const REGISTRY = /^[a-z0-9]([a-z0-9.-]{0,252}[a-z0-9])?(:\d{1,5})?(\/[a-z0-9]([a-z0-9._-]{0,126}[a-z0-9])?)*$/
/** A label key: an optional DNS prefix and a name. */
const LABEL_KEY = /^([a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?\/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/

export const isRegistry = (v: string) => REGISTRY.test(v)
export const isLabelKey = (v: string) => LABEL_KEY.test(v)
export const isNamespaceName = (v: string) => NAMESPACE.test(v)

function stringList(v: unknown, valid: (s: string) => boolean): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > MAX_LIST) return null
  const out = v.map(x => (typeof x === 'string' ? x.trim() : ''))
  if (!out.every(valid)) return null
  return [...new Set(out)]
}

function parseParams(id: RuleId, raw: unknown): RuleParams | null {
  const p = (raw ?? {}) as Record<string, unknown>
  if (typeof p !== 'object' || Array.isArray(p)) return null
  switch (id) {
    case 'allowed-registries': {
      const registries = stringList(p.registries, isRegistry)
      return registries ? { registries } : null
    }
    case 'require-resources':
      if (p.cpuLimit !== undefined && typeof p.cpuLimit !== 'boolean') return null
      return { cpuLimit: p.cpuLimit === true }
    case 'required-labels': {
      const labels = stringList(p.labels, isLabelKey)
      return labels ? { labels } : null
    }
    case 'pod-security':
      if (p.level !== undefined && p.level !== 'baseline' && p.level !== 'restricted') return null
      return { level: p.level === 'restricted' ? 'restricted' : 'baseline' }
    default:
      return {}
  }
}

/** Why a rule cannot be turned on as set: a list it needs is empty. */
export function ruleIncomplete(id: RuleId, s: RuleSetting): 'registries' | 'labels' | null {
  if (!s.enabled) return null
  if (id === 'allowed-registries' && !(s.params.registries ?? []).length) return 'registries'
  if (id === 'required-labels' && !(s.params.labels ?? []).length) return 'labels'
  return null
}

/**
 * The settings a request body carries, checked: every rule known, each mode,
 * list and namespace well formed. Null when anything is not.
 */
export function parseSettings(body: unknown): PolicySettings | null {
  const b = body as { rules?: unknown; failClosed?: unknown } | null
  if (!b || typeof b !== 'object' || !b.rules || typeof b.rules !== 'object' || Array.isArray(b.rules)) return null
  if (b.failClosed !== undefined && typeof b.failClosed !== 'boolean') return null
  const out = defaultSettings()
  const rules = b.rules as Record<string, unknown>
  if (Object.keys(rules).some(k => !isRuleId(k))) return null
  for (const id of RULE_IDS) {
    const r = rules[id] as Record<string, unknown> | undefined
    if (r === undefined) continue
    if (!r || typeof r !== 'object' || typeof r.enabled !== 'boolean' || (r.mode !== 'Audit' && r.mode !== 'Enforce')) return null
    const params = parseParams(id, r.params)
    const excluded = RULE_WITHOUT_EXCLUSIONS.has(id) ? [] : stringList(r.excluded, isNamespaceName)
    if (!params || !excluded) return null
    out.rules[id] = { enabled: r.enabled, mode: r.mode, params, excluded }
  }
  out.failClosed = b.failClosed === true
  return out
}

/** Settings as stored, completed with the defaults of rules added since. */
export function settingsFromStore(raw: unknown, failClosed: boolean): PolicySettings {
  return parseSettings({ rules: raw ?? {}, failClosed }) ?? { ...defaultSettings(), failClosed }
}

// ---- The policies ----

type Obj = Record<string, unknown>
const POD_KINDS = [
  { apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['pods', 'replicationcontrollers'] },
  { apiGroups: ['apps'], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['deployments', 'daemonsets', 'statefulsets', 'replicasets'] },
  { apiGroups: ['batch'], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['jobs', 'cronjobs'] },
  // `kubectl debug` adds its container through this subresource: judged like the pod.
  { apiGroups: [''], apiVersions: ['v1'], operations: ['UPDATE'], resources: ['pods/ephemeralcontainers'] },
]
const POD_SPEC = 'object.spec.?jobTemplate.?spec.?template.?spec.orValue(object.spec.?template.?spec.orValue(object.spec))'
const POD_META = 'object.spec.?jobTemplate.?spec.?template.?metadata.orValue(object.spec.?template.?metadata.orValue(object.metadata))'
const CONTAINERS = 'variables.podSpec.?containers.orValue([]) + variables.podSpec.?initContainers.orValue([]) + variables.podSpec.?ephemeralContainers.orValue([])'
const podVariables = [
  { name: 'podSpec', expression: POD_SPEC },
  { name: 'ctrs', expression: CONTAINERS },
]
/** A CEL string literal (the values are checked above; JSON escaping is CEL's). */
const lit = (s: string) => JSON.stringify(s)
const listLit = (xs: readonly string[]) => `[${xs.map(lit).join(', ')}]`

type Validation = { expression: string; message?: string; messageExpression?: string }
interface RuleBody {
  resourceRules: Obj[]
  variables?: { name: string; expression: string }[]
  validations: Validation[]
  /** Namespaces the rule is bound to (rule 5), instead of every one but the excluded. */
  onlyNamespaces?: string[]
  /** Project namespaces only (rule 4). */
  projectsOnly?: boolean
}

function registriesRule(s: RuleSetting): RuleBody {
  const allowed = s.params.registries ?? []
  // An image without a registry is Docker Hub's, as the container runtime reads it.
  const full = "variables.images.map(i, i.split('/').size() > 1 && (i.split('/')[0].contains('.') || i.split('/')[0].contains(':') || i.split('/')[0] == 'localhost') ? i : (i.split('/').size() > 1 ? 'docker.io/' + i : 'docker.io/library/' + i))"
  return {
    resourceRules: POD_KINDS,
    variables: [
      ...podVariables,
      { name: 'images', expression: 'variables.ctrs.map(c, c.image)' },
      { name: 'refs', expression: full },
      { name: 'refused', expression: `variables.refs.filter(i, !${listLit(allowed)}.exists(r, i.startsWith(r + '/')))` },
    ],
    validations: [{
      expression: 'size(variables.refused) == 0',
      messageExpression: `'image ' + variables.refused[0] + ' does not come from an allowed registry (${allowed.join(', ')})'`,
    }],
  }
}

function latestRule(): RuleBody {
  return {
    resourceRules: POD_KINDS,
    variables: [
      ...podVariables,
      {
        name: 'unpinned',
        expression: "variables.ctrs.map(c, c.image).filter(i, !i.contains('@') && (!i.split('/')[i.split('/').size() - 1].contains(':') || i.endsWith(':latest')))",
      },
    ],
    validations: [{
      expression: 'size(variables.unpinned) == 0',
      messageExpression: "'image ' + variables.unpinned[0] + ' has no tag or uses latest: pin a version or a digest'",
    }],
  }
}

function resourcesRule(s: RuleSetting): RuleBody {
  const cpuLimit = s.params.cpuLimit === true
  const checks = ['c.?resources.?requests.?cpu.hasValue()', 'c.?resources.?requests.?memory.hasValue()', 'c.?resources.?limits.?memory.hasValue()', ...(cpuLimit ? ['c.?resources.?limits.?cpu.hasValue()'] : [])]
  const what = cpuLimit ? 'CPU and memory requests and limits' : 'CPU and memory requests and a memory limit'
  return {
    resourceRules: POD_KINDS,
    variables: [
      { name: 'podSpec', expression: POD_SPEC },
      // Ephemeral containers take no resources.
      { name: 'missing', expression: `(variables.podSpec.?containers.orValue([]) + variables.podSpec.?initContainers.orValue([])).filter(c, !(${checks.join(' && ')}))` },
    ],
    validations: [{
      expression: 'size(variables.missing) == 0',
      messageExpression: `'container ' + variables.missing[0].name + ' must set ${what}'`,
    }],
  }
}

/**
 * The cluster's Service exposure setting for project members, held by the
 * cluster for every way in (kubectl, Helm), as ProxCenter's apply holds it:
 * a NodePort and externalIPs with the NodePort permission, a LoadBalancer with
 * its own, and with NodePort closed a LoadBalancer that opens no node port.
 */
function exposureRule(ctx: PolicyContext): RuleBody {
  const { nodePort, loadBalancer } = ctx.exposure
  const v: Validation[] = []
  if (!nodePort) {
    v.push({ expression: "variables.type != 'NodePort'", message: 'NodePort Services are not allowed to project members on this cluster' })
    v.push({ expression: 'size(object.spec.?externalIPs.orValue([])) == 0', message: 'externalIPs are not allowed to project members on this cluster (they go with the NodePort permission)' })
  }
  if (!loadBalancer) v.push({ expression: "variables.type != 'LoadBalancer'", message: 'LoadBalancer Services are not allowed to project members on this cluster' })
  if (loadBalancer && !nodePort) {
    v.push({
      expression: "variables.type != 'LoadBalancer' || (object.spec.?allocateLoadBalancerNodePorts.orValue(true) == false && object.spec.?ports.orValue([]).all(p, p.?nodePort.orValue(0) == 0) && object.spec.?externalTrafficPolicy.orValue('Cluster') != 'Local' && object.spec.?healthCheckNodePort.orValue(0) == 0)",
      message: 'A LoadBalancer Service of a project member must open no node port (allocateLoadBalancerNodePorts: false, no nodePort, no externalTrafficPolicy: Local and its health check port)',
    })
  }
  if (v.length === 0) v.push({ expression: 'true', message: 'every exposure is allowed' })
  return {
    resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['services'] }],
    variables: [{ name: 'type', expression: "object.spec.?type.orValue('ClusterIP')" }],
    validations: v,
    projectsOnly: true,
  }
}

function defaultNamespaceRule(): RuleBody {
  return {
    resourceRules: POD_KINDS,
    validations: [{ expression: 'false', message: 'workloads are not allowed in the default namespace: use a namespace of their own' }],
    onlyNamespaces: ['default'],
  }
}

function labelsRule(s: RuleSetting): RuleBody {
  const labels = s.params.labels ?? []
  return {
    resourceRules: POD_KINDS,
    variables: [
      // The labels the pods carry: a controller's pod template, a pod's own.
      { name: 'podLabels', expression: `${POD_META}.?labels.orValue({})` },
      { name: 'missing', expression: `${listLit(labels)}.filter(l, !(l in variables.podLabels) || variables.podLabels[l] == '')` },
    ],
    validations: [{
      expression: 'size(variables.missing) == 0',
      messageExpression: `'pods must carry the label ' + variables.missing[0] + ' (required: ${labels.join(', ')})'`,
    }],
  }
}

const BASELINE_CAPABILITIES = ['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT']
const SAFE_SYSCTLS = [
  'kernel.shm_rmid_forced', 'net.ipv4.ip_local_port_range', 'net.ipv4.ip_unprivileged_port_start', 'net.ipv4.tcp_syncookies', 'net.ipv4.ping_group_range',
  'net.ipv4.ip_local_reserved_ports', 'net.ipv4.tcp_keepalive_time', 'net.ipv4.tcp_fin_timeout', 'net.ipv4.tcp_keepalive_intvl', 'net.ipv4.tcp_keepalive_probes',
]
const SELINUX_TYPES = ['', 'container_t', 'container_init_t', 'container_kvm_t', 'container_engine_t']
const RESTRICTED_VOLUMES = ['configMap', 'csi', 'downwardAPI', 'emptyDir', 'ephemeral', 'persistentVolumeClaim', 'projected', 'secret', 'image']

/** The Pod Security Standards, one validation per control, as Kubernetes' own admission judges them. */
function podSecurityRule(s: RuleSetting): RuleBody {
  const sc = 'variables.podSpec.?securityContext'
  const baseline: Validation[] = [
    { expression: `!(${sc}.?windowsOptions.?hostProcess.orValue(false)) && variables.ctrs.all(c, !c.?securityContext.?windowsOptions.?hostProcess.orValue(false))`, message: 'baseline: Windows HostProcess pods are not allowed' },
    { expression: '!variables.podSpec.?hostNetwork.orValue(false) && !variables.podSpec.?hostPID.orValue(false) && !variables.podSpec.?hostIPC.orValue(false)', message: 'baseline: host namespaces (hostNetwork, hostPID, hostIPC) are not allowed' },
    { expression: 'variables.ctrs.all(c, !c.?securityContext.?privileged.orValue(false))', message: 'baseline: privileged containers are not allowed' },
    { expression: `variables.ctrs.all(c, c.?securityContext.?capabilities.?add.orValue([]).all(x, x in ${listLit(BASELINE_CAPABILITIES)}))`, message: 'baseline: adding capabilities beyond the default set is not allowed' },
    { expression: 'variables.podSpec.?volumes.orValue([]).all(v, !has(v.hostPath))', message: 'baseline: hostPath volumes are not allowed' },
    { expression: 'variables.ctrs.all(c, c.?ports.orValue([]).all(p, p.?hostPort.orValue(0) == 0))', message: 'baseline: host ports are not allowed' },
    { expression: `${sc}.?appArmorProfile.?type.orValue('RuntimeDefault') in ['RuntimeDefault', 'Localhost'] && variables.ctrs.all(c, c.?securityContext.?appArmorProfile.?type.orValue('RuntimeDefault') in ['RuntimeDefault', 'Localhost'])`, message: 'baseline: the AppArmor profile must be RuntimeDefault or Localhost' },
    { expression: `([${sc}.?seLinuxOptions.orValue({})] + variables.ctrs.map(c, c.?securityContext.?seLinuxOptions.orValue({}))).all(o, o.?type.orValue('') in ${listLit(SELINUX_TYPES)} && o.?user.orValue('') == '' && o.?role.orValue('') == '')`, message: 'baseline: custom SELinux options are not allowed' },
    { expression: "variables.ctrs.all(c, c.?securityContext.?procMount.orValue('Default') == 'Default')", message: 'baseline: an unmasked /proc mount is not allowed' },
    { expression: `${sc}.?seccompProfile.?type.orValue('') != 'Unconfined' && variables.ctrs.all(c, c.?securityContext.?seccompProfile.?type.orValue('') != 'Unconfined')`, message: 'baseline: the Unconfined seccomp profile is not allowed' },
    { expression: `${sc}.?sysctls.orValue([]).all(x, x.name in ${listLit(SAFE_SYSCTLS)})`, message: 'baseline: unsafe sysctls are not allowed' },
  ]
  const restricted: Validation[] = [
    { expression: `variables.podSpec.?volumes.orValue([]).all(v, v.all(k, k in ${listLit([...RESTRICTED_VOLUMES, 'name'])}))`, message: 'restricted: only configMap, csi, downwardAPI, emptyDir, ephemeral, persistentVolumeClaim, projected, secret and image volumes are allowed' },
    { expression: 'variables.ctrs.all(c, c.?securityContext.?allowPrivilegeEscalation.orValue(true) == false)', message: 'restricted: every container must set allowPrivilegeEscalation: false' },
    { expression: `variables.podSpec.?hostUsers.orValue(true) == false || (${sc}.?runAsNonRoot.orValue(true) == true && variables.ctrs.all(c, c.?securityContext.?runAsNonRoot.orValue(${sc}.?runAsNonRoot.orValue(false)) == true))`, message: 'restricted: containers must run as non-root (runAsNonRoot: true)' },
    { expression: `${sc}.?runAsUser.orValue(1) != 0 && variables.ctrs.all(c, c.?securityContext.?runAsUser.orValue(1) != 0)`, message: 'restricted: runAsUser 0 (root) is not allowed' },
    { expression: `variables.ctrs.all(c, c.?securityContext.?seccompProfile.?type.orValue(${sc}.?seccompProfile.?type.orValue('')) in ['RuntimeDefault', 'Localhost'])`, message: 'restricted: the seccomp profile must be RuntimeDefault or Localhost' },
    { expression: "variables.ctrs.all(c, 'ALL' in c.?securityContext.?capabilities.?drop.orValue([]) && c.?securityContext.?capabilities.?add.orValue([]).all(x, x == 'NET_BIND_SERVICE'))", message: 'restricted: containers must drop ALL capabilities and may add NET_BIND_SERVICE only' },
  ]
  return {
    resourceRules: POD_KINDS,
    variables: podVariables,
    validations: s.params.level === 'restricted' ? [...baseline, ...restricted] : baseline,
  }
}

/** ProxCenter's quota, default requests and isolation policies, changed or removed by anyone else. */
function protectRule(): RuleBody {
  const managed = `oldObject.metadata.?labels[?${lit(MANAGED_BY_LABEL)}].orValue('') == ${lit(MANAGED_BY)}`
  return {
    resourceRules: [
      { apiGroups: [''], apiVersions: ['v1'], operations: ['UPDATE', 'DELETE'], resources: ['resourcequotas', 'limitranges'] },
      { apiGroups: ['networking.k8s.io'], apiVersions: ['v1'], operations: ['UPDATE', 'DELETE'], resources: ['networkpolicies'] },
    ],
    validations: [{
      // A namespace being deleted takes its objects with it, whoever removes them.
      expression: `namespaceObject.?metadata.?deletionTimestamp.hasValue() || !(oldObject.metadata.name in ${listLit(PROTECTED_OBJECT_NAMES)} || ${managed})`,
      messageExpression: "oldObject.kind + ' ' + oldObject.metadata.name + ' is set by ProxCenter: change it from ProxCenter'",
    }],
  }
}

function bodyOf(id: RuleId, s: RuleSetting, ctx: PolicyContext): RuleBody {
  switch (id) {
    case 'allowed-registries': return registriesRule(s)
    case 'disallow-latest': return latestRule()
    case 'require-resources': return resourcesRule(s)
    case 'service-exposure': return exposureRule(ctx)
    case 'disallow-default-namespace': return defaultNamespaceRule()
    case 'required-labels': return labelsRule(s)
    case 'pod-security': return podSecurityRule(s)
    default: return protectRule()
  }
}

function namespaceSelector(body: RuleBody, excluded: string[], ctx: PolicyContext): Obj {
  const name = 'kubernetes.io/metadata.name'
  if (body.onlyNamespaces) return { matchExpressions: [{ key: name, operator: 'In', values: body.onlyNamespaces }] }
  const values = [...new Set([...ctx.systemNamespaces, ...excluded])].sort((a, b) => a.localeCompare(b))
  return {
    matchExpressions: [
      { key: name, operator: 'NotIn', values },
      ...(body.projectsOnly ? [{ key: PROJECT_LABEL, operator: 'Exists' }] : []),
    ],
  }
}

/** Why a rule cannot be written on this cluster now; null when it can. */
export function ruleBlocked(id: RuleId, ctx: PolicyContext): 'identity_unknown' | null {
  return PROXCENTER_EXEMPT.has(id) && !ctx.proxcenterUser ? 'identity_unknown' : null
}

/** The ValidatingPolicy of one rule. */
export function buildPolicy(id: RuleId, s: RuleSetting, ctx: PolicyContext, failClosed: boolean): Obj {
  const body = bodyOf(id, s, ctx)
  const matchConditions = PROXCENTER_EXEMPT.has(id)
    ? [
      { name: 'not-proxcenter', expression: `request.?userInfo.?username.orValue('') != ${lit(ctx.proxcenterUser ?? '')}` },
      ...(id === 'protect-proxcenter-objects' ? [{ name: 'not-namespace-removal', expression: `!(request.?userInfo.?username.orValue('') in ${listLit(SYSTEM_DELETERS)})` }] : []),
    ]
    : undefined
  return {
    apiVersion: POLICY_API,
    kind: 'ValidatingPolicy',
    metadata: {
      name: policyName(id),
      labels: { [MANAGED_BY_LABEL]: MANAGED_BY, [RULE_LABEL]: id },
    },
    spec: {
      validationActions: [s.mode === 'Enforce' ? 'Deny' : 'Audit'],
      failurePolicy: failClosed ? 'Fail' : 'Ignore',
      evaluation: { background: { enabled: !ADMISSION_ONLY.has(id) } },
      // Pod controllers are matched as written: no generated variants, and
      // no ValidatingAdmissionPolicy (Kyverno's webhook keeps the failure policy).
      autogen: { podControllers: { controllers: [] }, validatingAdmissionPolicy: { enabled: false } },
      webhookConfiguration: { timeoutSeconds: 10 },
      matchConstraints: { namespaceSelector: namespaceSelector(body, s.excluded, ctx), resourceRules: body.resourceRules },
      ...(matchConditions ? { matchConditions } : {}),
      ...(body.variables ? { variables: body.variables } : {}),
      validations: body.validations,
    },
  }
}

/** The policies the settings make: one per rule turned on. */
export function desiredPolicies(settings: PolicySettings, ctx: PolicyContext): { id: RuleId; policy: Obj }[] {
  return RULE_IDS.filter(id => settings.rules[id].enabled).map(id => ({ id, policy: buildPolicy(id, settings.rules[id], ctx, settings.failClosed) }))
}
