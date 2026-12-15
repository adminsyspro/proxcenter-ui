import { describe, expect, it } from 'vitest'
import {
  CHECK_OF_RULE, RULE_IDS, buildPolicy, defaultSettings, desiredPolicies, isLabelKey, isRegistry, parseSettings, policyName, ruleBlocked,
  ruleIncomplete, ruleOfPolicy, settingsFromStore, type PolicyContext, type RuleSetting,
} from './catalog'

const ctx: PolicyContext = { exposure: { nodePort: false, loadBalancer: true }, proxcenterUser: 'system:admin', systemNamespaces: ['kube-system', 'kyverno'] }
const on = (s: Partial<RuleSetting> = {}): RuleSetting => ({ enabled: true, mode: 'Audit', params: {}, excluded: [], ...s })
const spec = (p: Record<string, any>) => p.spec as Record<string, any>
const validations = (p: Record<string, any>) => spec(p).validations as { expression: string; message?: string; messageExpression?: string }[]

describe('settings', () => {
  it('starts with every rule off, in Audit, letting a request through when Kyverno does not answer', () => {
    const s = defaultSettings()
    expect(Object.keys(s.rules)).toEqual([...RULE_IDS])
    expect(RULE_IDS.every(id => !s.rules[id].enabled && s.rules[id].mode === 'Audit')).toBe(true)
    expect(s.failClosed).toBe(false)
    expect(s.rules['pod-security'].params.level).toBe('baseline')
  })

  it('takes well formed rules and refuses anything else', () => {
    const body = { rules: { 'allowed-registries': { enabled: true, mode: 'Enforce', params: { registries: [' registry.example.com/team ', 'docker.io', 'docker.io'] }, excluded: ['team-a'] } }, failClosed: true }
    const s = parseSettings(body)!
    expect(s.rules['allowed-registries']).toEqual({ enabled: true, mode: 'Enforce', params: { registries: ['registry.example.com/team', 'docker.io'] }, excluded: ['team-a'] })
    expect(s.rules['disallow-latest'].enabled).toBe(false)
    expect(s.failClosed).toBe(true)
    for (const bad of [
      null, {}, { rules: [] }, { rules: { nope: {} } },
      { rules: { 'disallow-latest': { enabled: 'yes', mode: 'Audit' } } },
      { rules: { 'disallow-latest': { enabled: true, mode: 'Warn' } } },
      { rules: { 'allowed-registries': { enabled: true, mode: 'Audit', params: { registries: ['https://x.io'] } } } },
      { rules: { 'required-labels': { enabled: true, mode: 'Audit', params: { labels: ['bad label'] } } } },
      { rules: { 'pod-security': { enabled: true, mode: 'Audit', params: { level: 'privileged' } } } },
      { rules: { 'require-resources': { enabled: true, mode: 'Audit', params: { cpuLimit: 'yes' } } } },
      { rules: { 'disallow-latest': { enabled: true, mode: 'Audit', excluded: ['Bad_NS'] } } },
      { rules: { 'disallow-latest': { enabled: true, mode: 'Audit', excluded: Array.from({ length: 21 }, (_, i) => `ns${i}`) } } },
      { rules: {}, failClosed: 'no' },
    ]) expect(parseSettings(bad)).toBeNull()
  })

  it('keeps no exclusion on the rule bound to the default namespace', () => {
    const s = parseSettings({ rules: { 'disallow-default-namespace': { enabled: true, mode: 'Audit', excluded: ['x'] } } })!
    expect(s.rules['disallow-default-namespace'].excluded).toEqual([])
  })

  it('reads stored settings, completed with defaults, and falls back to them on anything broken', () => {
    expect(settingsFromStore({ 'disallow-latest': { enabled: true, mode: 'Enforce' } }, false).rules['disallow-latest'].mode).toBe('Enforce')
    expect(settingsFromStore('garbage', true)).toEqual({ ...defaultSettings(), failClosed: true })
    expect(settingsFromStore(null, false)).toEqual(defaultSettings())
  })

  it('says when a rule on lacks the list it needs', () => {
    expect(ruleIncomplete('allowed-registries', on({ params: { registries: [] } }))).toBe('registries')
    expect(ruleIncomplete('required-labels', on())).toBe('labels')
    expect(ruleIncomplete('required-labels', on({ params: { labels: ['team'] } }))).toBeNull()
    expect(ruleIncomplete('allowed-registries', { ...on(), enabled: false })).toBeNull()
  })

  it('checks registries and label keys', () => {
    expect(['docker.io', 'registry.example.com:5000/team/sub', 'localhost:5000'].every(isRegistry)).toBe(true)
    expect(['https://docker.io', 'Docker.io', 'a/', ''].some(isRegistry)).toBe(false)
    expect(['team', 'app.kubernetes.io/name'].every(isLabelKey)).toBe(true)
    expect(isLabelKey('a b')).toBe(false)
  })
})

describe('policies', () => {
  it('names a policy after its rule, labelled as ProxCenter\'s', () => {
    const p = buildPolicy('disallow-latest', on(), ctx, false)
    expect(p).toMatchObject({
      apiVersion: 'policies.kyverno.io/v1', kind: 'ValidatingPolicy',
      metadata: { name: 'pxc-disallow-latest', labels: { 'app.kubernetes.io/managed-by': 'proxcenter', 'proxcenter.io/policy-rule': 'disallow-latest' } },
    })
    expect(policyName('pod-security')).toBe('pxc-pod-security')
    expect(ruleOfPolicy('pxc-pod-security')).toBe('pod-security')
    expect(ruleOfPolicy('pxc-unknown')).toBeNull()
    expect(ruleOfPolicy('require-labels')).toBeNull()
  })

  it('reports in Audit, refuses in Enforce, and lets requests through when Kyverno does not answer unless asked', () => {
    expect(spec(buildPolicy('disallow-latest', on(), ctx, false))).toMatchObject({ validationActions: ['Audit'], failurePolicy: 'Ignore' })
    expect(spec(buildPolicy('disallow-latest', on({ mode: 'Enforce' }), ctx, true))).toMatchObject({ validationActions: ['Deny'], failurePolicy: 'Fail' })
  })

  it('never generates pod controller variants nor a ValidatingAdmissionPolicy, and scans what exists', () => {
    const s = spec(buildPolicy('require-resources', on(), ctx, false))
    expect(s.autogen).toEqual({ podControllers: { controllers: [] }, validatingAdmissionPolicy: { enabled: false } })
    expect(s.evaluation).toEqual({ background: { enabled: true } })
    expect(s.matchConstraints.resourceRules.flatMap((r: any) => r.resources)).toEqual(expect.arrayContaining(['pods', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs', 'replicasets']))
    // kubectl debug adds its container through the subresource: judged too.
    expect(s.matchConstraints.resourceRules).toContainEqual({ apiGroups: [''], apiVersions: ['v1'], operations: ['UPDATE'], resources: ['pods/ephemeralcontainers'] })
  })

  it('leaves the system namespaces and the excluded ones alone', () => {
    const s = spec(buildPolicy('disallow-latest', on({ excluded: ['legacy', 'kyverno'] }), ctx, false))
    expect(s.matchConstraints.namespaceSelector).toEqual({ matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: ['kube-system', 'kyverno', 'legacy'] }] })
  })

  it('binds the default namespace rule to default only', () => {
    const s = spec(buildPolicy('disallow-default-namespace', on(), ctx, false))
    expect(s.matchConstraints.namespaceSelector).toEqual({ matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: ['default'] }] })
    expect(validations(buildPolicy('disallow-default-namespace', on(), ctx, false))[0].expression).toBe('false')
  })

  it('lists the allowed registries in the rule, Docker Hub images read as docker.io', () => {
    const v = buildPolicy('allowed-registries', on({ params: { registries: ['registry.example.com', 'docker.io/library'] } }), ctx, false)
    const vars = spec(v).variables.map((x: any) => x.expression).join('\n')
    expect(vars).toContain('["registry.example.com", "docker.io/library"]')
    expect(vars).toContain("'docker.io/library/' + i")
    expect(validations(v)[0].messageExpression).toContain('registry.example.com, docker.io/library')
  })

  it('requires the memory limit always and the CPU limit when asked', () => {
    const plain = JSON.stringify(spec(buildPolicy('require-resources', on(), ctx, false)))
    expect(plain).toContain('limits.?memory')
    expect(plain).not.toContain('limits.?cpu')
    expect(JSON.stringify(spec(buildPolicy('require-resources', on({ params: { cpuLimit: true } }), ctx, false)))).toContain('limits.?cpu')
  })

  it('reads the labels pods carry, from a controller\'s template or a pod\'s own', () => {
    const v = buildPolicy('required-labels', on({ params: { labels: ['team'] } }), ctx, false)
    expect(spec(v).variables[0].expression).toContain('object.spec.?template.?metadata')
    expect(spec(v).variables[1].expression).toContain('["team"]')
  })

  it('adds the restricted controls on top of baseline', () => {
    const base = validations(buildPolicy('pod-security', on({ params: { level: 'baseline' } }), ctx, false))
    const restricted = validations(buildPolicy('pod-security', on({ params: { level: 'restricted' } }), ctx, false))
    expect(base.every(v => v.message!.startsWith('baseline:'))).toBe(true)
    expect(restricted.length).toBeGreaterThan(base.length)
    expect(restricted.some(v => v.message!.includes('runAsNonRoot'))).toBe(true)
  })

  describe('service exposure (rule 4) follows the members\' setting', () => {
    const exposureOf = (nodePort: boolean, loadBalancer: boolean) => buildPolicy('service-exposure', on(), { ...ctx, exposure: { nodePort, loadBalancer } }, false)

    it('in project namespaces only, ProxCenter\'s own writes exempt, judged in background scans too', () => {
      const s = spec(exposureOf(false, true))
      expect(s.matchConstraints.namespaceSelector.matchExpressions).toContainEqual({ key: 'proxcenter.io/project', operator: 'Exists' })
      expect(s.matchConstraints.resourceRules).toEqual([{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['services'] }])
      expect(s.matchConditions).toEqual([{ name: 'not-proxcenter', expression: "request.?userInfo.?username.orValue('') != \"system:admin\"" }])
      expect(s.evaluation.background.enabled).toBe(true)
    })

    it('NodePort closed: NodePort, externalIPs and a LoadBalancer opening node ports are refused', () => {
      const v = validations(exposureOf(false, true)).map(x => x.expression)
      expect(v).toEqual([
        "variables.type != 'NodePort'",
        'size(object.spec.?externalIPs.orValue([])) == 0',
        expect.stringContaining('allocateLoadBalancerNodePorts.orValue(true) == false'),
      ])
      // Nor the health check port externalTrafficPolicy Local opens on every node.
      expect(validations(exposureOf(false, true))[2].expression).toContain("externalTrafficPolicy.orValue('Cluster') != 'Local' && object.spec.?healthCheckNodePort.orValue(0) == 0")
    })

    it('LoadBalancer closed too: a LoadBalancer is refused', () => {
      expect(validations(exposureOf(false, false)).map(x => x.expression)).toContain("variables.type != 'LoadBalancer'")
    })

    it('NodePort open: only a LoadBalancer when it is closed, nothing when both are open', () => {
      expect(validations(exposureOf(true, false)).map(x => x.expression)).toEqual(["variables.type != 'LoadBalancer'"])
      expect(validations(exposureOf(true, true)).map(x => x.expression)).toEqual(['true'])
    })
  })

  it('protects ProxCenter\'s objects at admission only, from anyone but ProxCenter and namespace removal', () => {
    const s = spec(buildPolicy('protect-proxcenter-objects', on(), ctx, false))
    expect(s.evaluation.background.enabled).toBe(false)
    expect(s.matchConstraints.resourceRules.flatMap((r: any) => r.operations)).not.toContain('CREATE')
    expect(s.matchConditions.map((c: any) => c.name)).toEqual(['not-proxcenter', 'not-namespace-removal'])
    expect(s.matchConditions[1].expression).toContain('system:serviceaccount:kube-system:namespace-controller')
    expect(s.matchConditions[1].expression).toContain('system:kube-controller-manager')
    // A namespace being deleted takes its objects, whoever the controller acts as.
    expect(s.validations[0].expression.startsWith('namespaceObject.?metadata.?deletionTimestamp.hasValue() || ')).toBe(true)
    expect(s.validations[0].expression).toContain('"proxcenter-quota", "proxcenter-defaults", "proxcenter-project-isolation"')
    expect(s.validations[0].expression).toContain('labels[?"app.kubernetes.io/managed-by"]')
  })

  it('refuses a rule exempting ProxCenter when its identity is unknown', () => {
    const blind = { ...ctx, proxcenterUser: null }
    expect(ruleBlocked('service-exposure', blind)).toBe('identity_unknown')
    expect(ruleBlocked('protect-proxcenter-objects', blind)).toBe('identity_unknown')
    expect(ruleBlocked('disallow-latest', blind)).toBeNull()
    expect(ruleBlocked('service-exposure', ctx)).toBeNull()
  })

  it('writes one policy per rule turned on', () => {
    const s = defaultSettings()
    s.rules['disallow-latest'].enabled = true
    s.rules['pod-security'].enabled = true
    expect(desiredPolicies(s, ctx).map(p => p.id)).toEqual(['disallow-latest', 'pod-security'])
  })

  it('names the compliance checks a rule in Enforce guards', () => {
    expect(CHECK_OF_RULE).toEqual({ 'require-resources': 'k8s_resource_limits', 'disallow-latest': 'k8s_image_tags' })
  })
})
