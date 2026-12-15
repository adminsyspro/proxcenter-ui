import { describe, expect, it } from 'vitest'
import { isPresetName, parsePreset, presetName, presetPolicy, validCidr } from './presets'

describe('network presets: the request', () => {
  it('reads a preset, and for addresses a CIDR and ports (TCP unless said, once each)', () => {
    expect(parsePreset({ preset: 'deny-all', cidr: 'x' })).toEqual({ ok: true, value: { preset: 'deny-all' } })
    expect(parsePreset({ preset: 'cidr', cidr: '10.0.0.0/8', ports: [{ port: 443 }, { port: 443, protocol: 'TCP' }, { port: 53, protocol: 'UDP' }] }))
      .toEqual({ ok: true, value: { preset: 'cidr', cidr: '10.0.0.0/8', ports: [{ protocol: 'TCP', port: 443 }, { protocol: 'UDP', port: 53 }] } })
    expect(parsePreset({ preset: 'cidr', cidr: 'FD00::/8' })).toEqual({ ok: true, value: { preset: 'cidr', cidr: 'fd00::/8', ports: [] } })
  })

  it('refuses an unknown preset, a bad network, bad ports, egress included', () => {
    expect(parsePreset({ preset: 'dns-egress' })).toEqual({ ok: false, error: 'invalid_preset' })
    expect(parsePreset(null)).toEqual({ ok: false, error: 'invalid_preset' })
    expect(parsePreset({ preset: 'cidr', cidr: '10.0.0.0/33' })).toEqual({ ok: false, error: 'invalid_cidr' })
    for (const ports of [[{ port: 0 }], [{ port: 70000 }], [{ port: 80, protocol: 'SCTP' }], [{ port: '80' }], 'x', Array.from({ length: 11 }, (_, i) => ({ port: i + 1 }))]) {
      expect(parsePreset({ preset: 'cidr', cidr: '10.0.0.0/8', ports })).toEqual({ ok: false, error: 'invalid_ports' })
    }
  })

  it('knows IPv4 and IPv6 networks', () => {
    for (const ok of ['0.0.0.0/0', '192.168.1.0/24', '::/0', '2001:db8::/32', '2001:0db8:0000:0000:0000:0000:0000:0001/128']) expect(validCidr(ok)).toBe(true)
    for (const bad of ['10.0.0.0', '256.0.0.0/8', '1.2.3/8', '2001:db8:::1/64', '2001:db8::1::2/64', '1:2:3:4:5:6:7/64', '12345::/16', 42]) expect(validCidr(bad)).toBe(false)
  })
})

describe('network presets: the policy', () => {
  const ctx = { projectNamespaces: ['a1', 'a2'], ingress: [{ namespace: 'kube-system', workload: 'traefik', selector: { 'app.kubernetes.io/name': 'traefik' } }] }

  it('names each one, an address rule by its network and ports', () => {
    expect(presetName({ preset: 'deny-all' })).toBe('proxcenter-deny-all')
    expect(presetName({ preset: 'cidr', cidr: '10.0.0.0/8', ports: [{ protocol: 'TCP', port: 443 }, { protocol: 'UDP', port: 53 }] })).toBe('proxcenter-allow-cidr-10-0-0-0-8-tcp443-udp53')
    expect(presetName({ preset: 'cidr', cidr: '2001:db8::/32' })).toBe('proxcenter-allow-cidr-2001-db8-32')
    expect(isPresetName('proxcenter-allow-same-project')).toBe(true)
    expect(isPresetName('proxcenter-allow-cidr-10-0-0-0-8')).toBe(true)
    expect(isPresetName('proxcenter-project-isolation')).toBe(false)
    expect(isPresetName('team-policy')).toBe(false)
    // The name goes into the API path: never a "/" nor a ".".
    for (const bad of ['proxcenter-allow-cidr-a/../../api/v1/namespaces/x/resourcequotas/proxcenter-quota', 'proxcenter-allow-cidr-a.b', 'proxcenter-allow-cidr-', 'proxcenter-allow-cidr-10-', 'proxcenter-allow-cidr-A', `proxcenter-allow-cidr-${'1'.repeat(201)}`, 42, null]) {
      expect(isPresetName(bad)).toBe(false)
    }
  })

  it('writes inbound rules only, labelled as ProxCenter\'s, on every pod of the namespace', () => {
    const spec = (preset: any, extra = {}) => {
      const r = presetPolicy({ namespace: 'a1', preset, ...extra }, ctx)
      if (r.ok === false) throw new Error(r.error)
      expect(r.policy.metadata.labels).toEqual({ 'app.kubernetes.io/managed-by': 'proxcenter' })
      expect(r.policy.spec.policyTypes).toEqual(['Ingress'])
      expect(r.policy.spec.podSelector).toEqual({})
      return r.policy.spec.ingress
    }
    expect(spec('deny-all')).toEqual([])
    expect(spec('same-namespace')).toEqual([{ from: [{ podSelector: {} }] }])
    expect(spec('same-project')).toEqual([{ from: [{ namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: ['a1', 'a2'] }] } }] }])
    expect(spec('from-ingress')).toEqual([{ from: [{ namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'In', values: ['kube-system'] }] }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } } }] }])
    expect(spec('cidr', { cidr: '10.0.0.0/8', ports: [{ protocol: 'TCP', port: 443 }] })).toEqual([{ from: [{ ipBlock: { cidr: '10.0.0.0/8' } }], ports: [{ protocol: 'TCP', port: 443 }] }])
    expect(spec('cidr', { cidr: '10.0.0.0/8' })).toEqual([{ from: [{ ipBlock: { cidr: '10.0.0.0/8' } }] }])
  })

  it('refuses the project rule outside a project, the ingress rule without a controller', () => {
    expect(presetPolicy({ namespace: 'x', preset: 'same-project' }, {})).toEqual({ ok: false, error: 'not_in_project' })
    expect(presetPolicy({ namespace: 'x', preset: 'from-ingress' }, { ingress: [] })).toEqual({ ok: false, error: 'no_ingress_controller' })
  })
})
