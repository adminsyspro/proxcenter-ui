import { describe, expect, it } from 'vitest'
import {
  addressLine, isNamespaceName, isReleaseNameInput, overridesOf, podSecurityRefusal, startingValues, storageLine, writeErrorKey, writeErrorMessageKey, yamlProblem,
} from './chartUi'

describe('chartUi', () => {
  it('validates release and namespace names as Helm and Kubernetes do', () => {
    expect(isReleaseNameInput('my-app.v2')).toBe(true)
    expect(isReleaseNameInput('App')).toBe(false)
    expect(isReleaseNameInput('a'.repeat(54))).toBe(false)
    expect(isNamespaceName('monitoring')).toBe(true)
    expect(isNamespaceName('a.b')).toBe(false)
    expect(isNamespaceName('a'.repeat(64))).toBe(false)
  })

  it('gives the line of a YAML error, none for valid or empty text', () => {
    expect(yamlProblem('a: 1\n')).toBeNull()
    expect(yamlProblem('')).toBeNull()
    expect(yamlProblem('# only comments\n')).toBeNull()
    expect(yamlProblem('a: 1\nb: [\n')?.line).toBeGreaterThanOrEqual(2)
    expect(yamlProblem('a: 1\na: 2\n')?.line).toBe(2)
    expect(yamlProblem('- 1\n')).toEqual({ line: 1, reason: null })
    expect(yamlProblem('just text\n')).toEqual({ line: 1, reason: null })
    expect(yamlProblem('~\n')).toBeNull()
  })

  it('tells whether the default StorageClass is the Proxmox CSI driver\'s', () => {
    const base = { metallb: 'absent' }
    expect(storageLine({ ...base, defaultClass: 'proxmox-zfs', defaultProvisioner: 'csi.proxmox.sinextra.dev' })).toEqual({ ok: true, key: 'storageOk', values: { class: 'proxmox-zfs' } })
    expect(storageLine({ ...base, defaultClass: 'local-path', defaultProvisioner: 'rancher.io/local-path' })).toEqual({ ok: false, key: 'storageForeign', values: { class: 'local-path' } })
    expect(storageLine({ ...base, defaultClass: null, defaultProvisioner: null })).toEqual({ ok: false, key: 'storageNone' })
  })

  it('tells who gives LoadBalancer addresses', () => {
    const base = { defaultClass: null }
    expect(addressLine({ ...base, metallb: 'foreign', serviceLb: true })).toEqual({ ok: true, key: 'lbOk' })
    expect(addressLine({ ...base, metallb: 'absent', serviceLb: true, otherLb: 'cilium' })).toEqual({ ok: true, key: 'lbServiceLb' })
    expect(addressLine({ ...base, metallb: 'absent', serviceLb: false, otherLb: 'cilium' })).toEqual({ ok: true, key: 'lbOther', values: { lb: 'Cilium' } })
    expect(addressLine({ ...base, metallb: 'absent', serviceLb: false, otherLb: 'kube-vip' })).toEqual({ ok: true, key: 'lbOther', values: { lb: 'kube-vip' } })
    expect(addressLine({ ...base, metallb: 'absent', serviceLb: false, otherLb: null })).toEqual({ ok: false, key: 'lbNone' })
  })

  it('keeps a known refusal code, folds the others into generic', () => {
    for (const c of ['release_exists', 'release_busy', 'helm_busy', 'managed_by_infra', 'digest_mismatch', 'mask_misplaced', 'source_not_supported', 'chart_too_large', 'not_installable', 'invalid_values', 'catalog_unreachable', 'catalog_rate_limited', 'chart_mismatch', 'cluster_unreachable']) {
      expect(writeErrorKey(c)).toBe(c)
    }
    expect(writeErrorKey('boom')).toBe('generic')
    expect(writeErrorKey(undefined)).toBe('generic')
  })

  it('reads a refusal under chart.error, a cluster that could not be read under the view\'s own error', () => {
    expect(writeErrorMessageKey('release_exists')).toBe('chart.error.release_exists')
    expect(writeErrorMessageKey('generic')).toBe('chart.error.generic')
    expect(writeErrorMessageKey('cluster_unreachable')).toBe('error.unreachable')
  })

  it('spots a Pod Security refusal in Helm\'s message', () => {
    expect(podSecurityRefusal('pods "x" is forbidden: violates PodSecurity "restricted:latest"')).toBe(true)
    expect(podSecurityRefusal('Deployment is forbidden: violates something')).toBe(true)
    expect(podSecurityRefusal('timed out waiting for the condition')).toBe(false)
    expect(podSecurityRefusal(undefined)).toBe(false)
  })

  it('reads the user\'s values of a release, a mapping or nothing', () => {
    expect(overridesOf('a: 1\nb:\n  c: x\n')).toEqual({ a: 1, b: { c: 'x' } })
    expect(overridesOf('')).toEqual({})
    expect(overridesOf('- 1\n')).toEqual({})
    expect(overridesOf('a: [\n')).toEqual({})
  })

  it('starts the editor on the defaults, with the user\'s values on upgrade', () => {
    expect(startingValues('a: 1\n', undefined)).toBe('a: 1\n')
    expect(startingValues('# c\na: 1\n', 'a: 2\n')).toContain('a: 2')
    expect(startingValues('# c\na: 1\n', 'a: 2\n')).toContain('# c')
  })
})
