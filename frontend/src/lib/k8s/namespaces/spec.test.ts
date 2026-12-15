import { describe, expect, it } from 'vitest'
import {
  isProtectedNamespace, isReservedKey, parseNamespaceCreate, parseNamespaceSettings, quotaHard, quotaOf, validKey, validNamespaceName,
} from './spec'
import { VELERO_NAMESPACE } from '@/lib/k8s/velero/values'
import { BRICK_NAMESPACE } from '@/lib/k8s/infra/bricks'

describe('namespace spec', () => {
  it.each([
    ['shop-prod', true], ['a', true], ['a'.repeat(63), true],
    ['a'.repeat(64), false], ['Shop', false], ['-shop', false], ['shop-', false], ['shop_prod', false], ['', false], [42, false],
  ])('name %s is %s', (name, ok) => {
    expect(validNamespaceName(name)).toBe(ok)
  })

  it('reads keys with or without a prefix, and tells Kubernetes\' own keys apart', () => {
    expect(validKey('team')).toBe(true)
    expect(validKey('example.com/team')).toBe(true)
    expect(validKey('Example.com/team')).toBe(false)
    expect(validKey('team name')).toBe(false)
    expect(isReservedKey('kubernetes.io/metadata.name')).toBe(true)
    expect(isReservedKey('pod-security.kubernetes.io/enforce')).toBe(true)
    expect(isReservedKey('kubectl.kubernetes.io/last-applied-configuration')).toBe(true)
    expect(isReservedKey('k8s.io/x')).toBe(true)
    expect(isReservedKey('app.kubernetes.io/managed-by')).toBe(true)
    expect(isReservedKey('argocd.argoproj.io/tracking-id')).toBe(true)
    expect(isReservedKey('kustomize.toolkit.fluxcd.io/name')).toBe(true)
    expect(isReservedKey('example.com/team')).toBe(false)
    expect(isReservedKey('team')).toBe(false)
  })

  it('protects the four namespaces of Kubernetes itself', () => {
    expect(['default', 'kube-system', 'kube-public', 'kube-node-lease'].every(isProtectedNamespace)).toBe(true)
    expect(isProtectedNamespace('monitoring')).toBe(false)
    // Where ProxCenter installs Velero and its bricks, with their credentials: never a project's, never created by hand.
    expect([VELERO_NAMESPACE, ...Object.values(BRICK_NAMESPACE)].every(isProtectedNamespace)).toBe(true)
    expect(['velero', 'csi-proxmox', 'metallb-system', 'kyverno'].every(isProtectedNamespace)).toBe(true)
  })

  it('takes a full namespace to create', () => {
    expect(parseNamespaceCreate({
      name: 'shop-prod', labels: { team: 'web' }, annotations: { 'example.com/owner': 'Jane Doe <jane@example.com>' },
      podSecurity: 'baseline', quota: { cpu: '4', memory: '8Gi', pods: 50 },
    })).toEqual({ ok: true, value: {
      name: 'shop-prod', labels: { team: 'web' }, annotations: { 'example.com/owner': 'Jane Doe <jane@example.com>' },
      podSecurity: 'baseline', quota: { cpu: '4', memory: '8Gi', pods: 50 },
    } })
  })

  it('takes a bare name, with no quota and no level', () => {
    expect(parseNamespaceCreate({ name: 'shop' })).toEqual({ ok: true, value: { name: 'shop', labels: {}, annotations: {}, podSecurity: null, quota: null } })
    expect(parseNamespaceSettings({ quota: { cpu: '', memory: null, pods: '' } })).toMatchObject({ ok: true, value: { quota: null } })
  })

  it.each([
    [{ name: 'Shop' }, 'invalid_name'],
    [{ name: 'shop', labels: { team: 'web site' } }, 'invalid_labels'],
    [{ name: 'shop', labels: { 'pod-security.kubernetes.io/enforce': 'baseline' } }, 'invalid_labels'],
    [{ name: 'shop', labels: ['team'] }, 'invalid_labels'],
    [{ name: 'shop', annotations: { 'x/y/z': 'a' } }, 'invalid_annotations'],
    [{ name: 'shop', annotations: { a: 'x'.repeat(4097) } }, 'invalid_annotations'],
    [{ name: 'shop', podSecurity: 'strict' }, 'invalid_pod_security'],
    [{ name: 'shop', quota: { cpu: '4 cores' } }, 'invalid_quota'],
    [{ name: 'shop', quota: { cpu: '0' } }, 'invalid_quota'],
    [{ name: 'shop', quota: { memory: '8GB' } }, 'invalid_quota'],
    [{ name: 'shop', quota: { pods: 2.5 } }, 'invalid_quota'],
    [{ name: 'shop', quota: { pods: 0 } }, 'invalid_quota'],
  ])('refuses %j as %s', (body, error) => {
    expect(parseNamespaceCreate(body)).toEqual({ ok: false, error })
  })

  it('writes the quota as requests and pods, and reads it back', () => {
    expect(quotaHard({ cpu: '500m', memory: '512Mi', pods: null })).toEqual({ 'requests.cpu': '500m', 'requests.memory': '512Mi' })
    expect(quotaOf({ 'requests.cpu': '4', pods: '50' })).toEqual({ cpu: '4', memory: null, pods: 50 })
    expect(quotaOf({ 'limits.cpu': '4' })).toBeNull()
    expect(quotaOf(undefined)).toBeNull()
  })

  it('reads a quota back in whole cores and MiB for the sliders', async () => {
    const { cpuToCores, memoryToMiB } = await import('./spec')
    expect([cpuToCores('4'), cpuToCores('500m'), cpuToCores('2.5'), cpuToCores(null), cpuToCores('x')]).toEqual([4, 1, 3, null, null])
    expect([memoryToMiB('1Gi'), memoryToMiB('512Mi'), memoryToMiB('8G'), memoryToMiB('1Ti'), memoryToMiB(null)]).toEqual([1024, 512, 7630, 1048576, null])
  })
})
