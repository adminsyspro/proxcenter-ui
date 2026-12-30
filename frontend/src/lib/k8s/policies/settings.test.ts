import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ findUnique: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesPolicySettings: db } }))
const bricks = vi.hoisted(() => vi.fn())
vi.mock('@/lib/k8s/infra/repo', () => ({ getBricks: (...a: unknown[]) => bricks(...a) }))
const exposure = vi.hoisted(() => vi.fn())
vi.mock('@/lib/k8s/projects/exposure', () => ({ getMemberExposure: (...a: unknown[]) => exposure(...a) }))
const k = vi.hoisted(() => ({ identity: vi.fn(), sync: vi.fn() }))
vi.mock('./cluster', () => ({ proxcenterIdentity: (...a: unknown[]) => k.identity(...a), syncPolicies: (...a: unknown[]) => k.sync(...a) }))

import { defaultSettings } from './catalog'
import { RULE_SYSTEM_NAMESPACES, applyPolicySettings, deletePolicySettings, restorePolicies, enforcedRules, exposureRuleState, getPolicySettings, kyvernoBrick, refusalOf, resyncExposureRule } from './settings'

const input = { clusterId: 'c1', credentialVersion: 1 } as any
const ctx = { exposure: { nodePort: false, loadBalancer: true }, proxcenterUser: 'system:admin', systemNamespaces: RULE_SYSTEM_NAMESPACES }
const installed = (replicas = 1) => bricks.mockResolvedValue([{ brick: 'kyverno', status: 'installed', options: { replicas } }])
const withRule = (id: string, mode: 'Audit' | 'Enforce' = 'Audit', params = {}) => {
  const s = defaultSettings()
  s.rules[id as 'disallow-latest'] = { enabled: true, mode, params, excluded: [] }
  return s
}

beforeEach(() => {
  for (const f of [...Object.values(db), bricks, exposure, k.identity, k.sync]) f.mockReset()
  db.upsert.mockResolvedValue({})
  exposure.mockResolvedValue(ctx.exposure)
  k.identity.mockResolvedValue('system:admin')
  k.sync.mockResolvedValue({ ok: true, value: { applied: [], removed: [] } })
})

describe('stored settings', () => {
  it('reads the tenant\'s row only, the defaults otherwise', async () => {
    db.findUnique.mockResolvedValue({ tenantId: 't2', rules: { 'disallow-latest': { enabled: true, mode: 'Audit' } }, failClosed: false })
    expect(await getPolicySettings('t1', 'c1')).toEqual(defaultSettings())
    db.findUnique.mockResolvedValue({ tenantId: 't1', rules: { 'disallow-latest': { enabled: true, mode: 'Audit' } }, failClosed: true })
    const s = await getPolicySettings('t1', 'c1')
    expect(s.rules['disallow-latest'].enabled).toBe(true)
    expect(s.failClosed).toBe(true)
    await deletePolicySettings('t1', 'c1')
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { tenantId: 't1', clusterId: 'c1' } })
  })

  it('tells whether ProxCenter\'s Kyverno is installed and with how many replicas', async () => {
    bricks.mockResolvedValue([{ brick: 'kyverno', status: 'installing', options: { replicas: 3 } }])
    expect(await kyvernoBrick('t1', 'c1')).toEqual({ installed: false, replicas: 3 })
    bricks.mockResolvedValue([])
    expect(await kyvernoBrick('t1', 'c1')).toEqual({ installed: false, replicas: 1 })
  })

  it('never lets a rule touch the system namespaces, default aside', () => {
    expect(RULE_SYSTEM_NAMESPACES).toEqual(expect.arrayContaining(['kube-system', 'kyverno', 'proxcenter-users', 'velero', 'csi-proxmox', 'metallb-system']))
    expect(RULE_SYSTEM_NAMESPACES).not.toContain('default')
  })
})

describe('applying', () => {
  it('refuses before writing: fail closed without 3 replicas, a missing list, an unknown identity', () => {
    expect(refusalOf({ ...defaultSettings(), failClosed: true }, ctx, 1)).toEqual({ code: 'fail_closed_needs_replicas' })
    expect(refusalOf({ ...defaultSettings(), failClosed: true }, ctx, 3)).toBeNull()
    expect(refusalOf(withRule('required-labels'), ctx, 1)).toEqual({ code: 'incomplete', rule: 'required-labels', missing: 'labels' })
    expect(refusalOf(withRule('service-exposure'), { ...ctx, proxcenterUser: null }, 1)).toEqual({ code: 'identity_unknown', rule: 'service-exposure' })
  })

  it('writes the policies, then keeps the settings', async () => {
    k.sync.mockResolvedValue({ ok: true, value: { applied: ['disallow-latest'], removed: ['pod-security'] } })
    const s = withRule('disallow-latest', 'Enforce')
    expect(await applyPolicySettings('t1', 'c1', input, s, 'u1', 1)).toEqual({ ok: true, applied: ['disallow-latest'], removed: ['pod-security'] })
    expect(k.sync.mock.calls[0][1].map((p: any) => p.policy.metadata.name)).toEqual(['pxc-disallow-latest'])
    expect(db.upsert.mock.calls[0][0]).toMatchObject({ where: { clusterId: 'c1' }, create: { clusterId: 'c1', tenantId: 't1', updatedBy: 'u1' } })
  })

  it('keeps the settings before when the cluster refuses or a check fails', async () => {
    k.sync.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    expect(await applyPolicySettings('t1', 'c1', input, withRule('disallow-latest'), null, 1)).toEqual({ ok: false, refusal: { code: 'cluster', errorCode: 'forbidden' } })
    expect((await applyPolicySettings('t1', 'c1', input, withRule('required-labels'), null, 1)).ok).toBe(false)
    expect(db.upsert).not.toHaveBeenCalled()
  })
})

describe('the exposure rule follows the members\' setting', () => {
  it('writes rule 4 again when it is on and ProxCenter\'s Kyverno runs', async () => {
    db.findUnique.mockResolvedValue({ tenantId: 't1', rules: withRule('service-exposure', 'Enforce').rules, failClosed: false })
    installed()
    expect(await resyncExposureRule('t1', 'c1', input)).toBe('synced')
    expect(k.sync).toHaveBeenCalledTimes(1)
    k.sync.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await resyncExposureRule('t1', 'c1', input)).toBe('failed')
    expect(await exposureRuleState('t1', 'c1')).toBe('Enforce')
  })

  it('writes rule 4 with the setting about to be saved, not the one stored', async () => {
    db.findUnique.mockResolvedValue({ tenantId: 't1', rules: withRule('service-exposure', 'Enforce').rules, failClosed: false })
    installed()
    expect(await resyncExposureRule('t1', 'c1', input, { nodePort: true, loadBalancer: false })).toBe('synced')
    expect(exposure).not.toHaveBeenCalled()
    const v = k.sync.mock.calls[0][1][0].policy.spec.validations.map((x: any) => x.expression)
    expect(v).toEqual(["variables.type != 'LoadBalancer'"])
  })

  it('does nothing when the rule is off or Kyverno is not ProxCenter\'s', async () => {
    db.findUnique.mockResolvedValue(null)
    installed()
    expect(await resyncExposureRule('t1', 'c1', input)).toBe('skipped')
    expect(await exposureRuleState('t1', 'c1')).toBe('off')
    db.findUnique.mockResolvedValue({ tenantId: 't1', rules: withRule('service-exposure').rules, failClosed: false })
    bricks.mockResolvedValue([])
    expect(await resyncExposureRule('t1', 'c1', input)).toBe('skipped')
    expect(await exposureRuleState('t1', 'c1')).toBe('off')
    expect(k.sync).not.toHaveBeenCalled()
  })

  it('lists the rules in Enforce, none without ProxCenter\'s Kyverno', async () => {
    const s = withRule('disallow-latest', 'Enforce')
    s.rules['require-resources'] = { enabled: true, mode: 'Audit', params: {}, excluded: [] }
    db.findUnique.mockResolvedValue({ tenantId: 't1', rules: s.rules, failClosed: false })
    installed()
    expect(await enforcedRules('t1', 'c1')).toEqual(['disallow-latest'])
    bricks.mockResolvedValue([])
    expect(await enforcedRules('t1', 'c1')).toEqual([])
  })
})

describe('after an uninstall that failed', () => {
  it('writes the kept rules back, nothing when none is on', async () => {
    db.findUnique.mockResolvedValue({ tenantId: 't1', rules: withRule('disallow-latest', 'Enforce').rules, failClosed: false })
    installed(3)
    expect(await restorePolicies('t1', 'c1', input)).toBe('restored')
    expect(k.sync.mock.calls[0][1].map((p: any) => p.id)).toEqual(['disallow-latest'])
    k.sync.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect(await restorePolicies('t1', 'c1', input)).toBe('failed')
    db.findUnique.mockResolvedValue(null)
    expect(await restorePolicies('t1', 'c1', input)).toBe('skipped')
  })
})
