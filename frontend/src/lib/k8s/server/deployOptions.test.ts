import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  CoreV1Api: { listNamespacedConfigMap: vi.fn(), listNamespacedSecret: vi.fn(), listNamespacedResourceQuota: vi.fn() },
  StorageV1Api: { listStorageClass: vi.fn() },
  NetworkingV1Api: { listIngressClass: vi.fn() },
}))
const registry = vi.hoisted(() => new Map<unknown, unknown>())
const built = vi.hoisted(() => ({ ok: true }))
const lbMock = vi.hoisted(() => vi.fn())
vi.mock('./client', () => ({ buildKubeClient: () => (built.ok ? { ok: true, makeApiClient: (c: unknown) => registry.get(c) } : { ok: false, error: 'bad url' }) }))
vi.mock('../infra/detect', () => ({ loadBalancerPresent: (...a: unknown[]) => lbMock(...a) }))

import { CoreV1Api, NetworkingV1Api, StorageV1Api } from '@kubernetes/client-node'
import { readDeployOptions } from './deployOptions'
import { OPTIONS_KEY_LIMIT, OPTIONS_LIST_LIMIT } from '../forms/options'

registry.set(CoreV1Api, api.CoreV1Api).set(StorageV1Api, api.StorageV1Api).set(NetworkingV1Api, api.NetworkingV1Api)
const input = { clusterId: 'c1', credentialVersion: 1, server: 'https://k', cred: { type: 'token' as const, value: 't' } }
const b64 = (s: string) => Buffer.from(s).toString('base64')

beforeEach(() => {
  built.ok = true
  for (const g of Object.values(api)) for (const f of Object.values(g)) f.mockReset().mockResolvedValue({ items: [] })
  lbMock.mockReset().mockResolvedValue(false)
})

describe('readDeployOptions', () => {
  it('lists the classes of the cluster, the default and the Proxmox ones marked', async () => {
    api.StorageV1Api.listStorageClass.mockResolvedValue({ items: [
      { metadata: { name: 'proxmox-ceph', annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } }, provisioner: 'csi.proxmox.sinextra.dev' },
      { metadata: { name: 'local-path' }, provisioner: 'rancher.io/local-path' },
      { metadata: {} },
    ] })
    api.NetworkingV1Api.listIngressClass.mockResolvedValue({ items: [{ metadata: { name: 'traefik', annotations: { 'ingressclass.kubernetes.io/is-default-class': 'true' } } }, { metadata: { name: 'nginx' } }] })
    lbMock.mockResolvedValue(true)
    const r = await readDeployOptions(input)
    expect(r).toEqual({ ok: true, value: {
      storageClasses: [
        { name: 'local-path', isDefault: false, provisioner: 'rancher.io/local-path', proxmox: false },
        { name: 'proxmox-ceph', isDefault: true, provisioner: 'csi.proxmox.sinextra.dev', proxmox: true },
      ],
      ingressClasses: [{ name: 'nginx', isDefault: false }, { name: 'traefik', isDefault: true }],
      loadBalancer: true,
      namespace: null,
    } })
    // No namespace asked: nothing of a namespace is read.
    expect(api.CoreV1Api.listNamespacedSecret).not.toHaveBeenCalled()
    expect(api.StorageV1Api.listStorageClass).toHaveBeenCalledWith({ limit: OPTIONS_LIST_LIMIT })
  })

  it('a namespace: ConfigMaps and Secrets by name and key, sorted by what they are for, and its quotas', async () => {
    api.CoreV1Api.listNamespacedConfigMap.mockResolvedValue({ items: [
      { metadata: { name: 'web-config' }, data: { color: 'blue', 'app.properties': 'a=1' }, binaryData: { logo: b64('png') } },
      { metadata: { name: 'empty' } },
    ] })
    api.CoreV1Api.listNamespacedSecret.mockResolvedValue({ items: [
      { metadata: { name: 'db' }, type: 'Opaque', data: { password: b64('CANARY-db-password'), user: b64('CANARY-user') } },
      { metadata: { name: 'registry-cred' }, type: 'kubernetes.io/dockerconfigjson', data: { '.dockerconfigjson': b64('{"auths":{"r":{"password":"CANARY-registry"}}}') } },
      { metadata: { name: 'legacy-cred' }, type: 'kubernetes.io/dockercfg', data: { '.dockercfg': b64('CANARY-legacy') } },
      { metadata: { name: 'web-tls' }, type: 'kubernetes.io/tls', data: { 'tls.crt': b64('CANARY-cert'), 'tls.key': b64('CANARY-key') } },
      { metadata: { name: 'sh.helm.release.v1.web.v1' }, type: 'helm.sh/release.v1', data: { release: b64('CANARY-helm') } },
      { metadata: { name: 'sa-token' }, type: 'kubernetes.io/service-account-token', data: { token: b64('CANARY-token') } },
    ] })
    api.CoreV1Api.listNamespacedResourceQuota.mockResolvedValue({ items: [
      { metadata: { name: 'proxcenter-quota' }, spec: { hard: { 'requests.cpu': '1' } }, status: { hard: { 'requests.cpu': '1', pods: 10 }, used: { 'requests.cpu': '250m', pods: 3 } } },
      { metadata: { name: 'fresh' }, spec: { hard: { pods: '5' } } },
    ] })
    const r = await readDeployOptions(input, 'team')
    expect(r.value!.namespace).toEqual({
      name: 'team',
      configMaps: [{ name: 'empty', keys: [] }, { name: 'web-config', keys: ['app.properties', 'color', 'logo'] }],
      secrets: [{ name: 'db', keys: ['password', 'user'] }, { name: 'web-tls', keys: ['tls.crt', 'tls.key'] }],
      pullSecrets: ['legacy-cred', 'registry-cred'],
      tlsSecrets: ['web-tls'],
      quotas: [
        { name: 'fresh', hard: { pods: '5' }, used: {} },
        { name: 'proxcenter-quota', hard: { 'requests.cpu': '1', pods: '10' }, used: { 'requests.cpu': '250m', pods: '3' } },
      ],
      truncated: false,
    })
    expect(api.CoreV1Api.listNamespacedSecret).toHaveBeenCalledWith({ namespace: 'team', limit: OPTIONS_LIST_LIMIT })
    // Not one value of a Secret or of a ConfigMap, encoded or not.
    const text = JSON.stringify(r)
    for (const leak of ['CANARY', b64('CANARY-db-password'), 'blue', 'a=1']) expect(text).not.toContain(leak)
  })

  it('bounds the keys of an object, and says when a list was cut', async () => {
    const data = Object.fromEntries(Array.from({ length: OPTIONS_KEY_LIMIT + 20 }, (_, i) => [`k${String(i).padStart(4, '0')}`, 'v']))
    api.CoreV1Api.listNamespacedConfigMap.mockResolvedValue({ items: [{ metadata: { name: 'big' }, data }], metadata: { _continue: 'more' } })
    const ns = (await readDeployOptions(input, 'team')).value!.namespace!
    expect(ns.configMaps[0].keys).toHaveLength(OPTIONS_KEY_LIMIT)
    expect(ns.truncated).toBe(true)
  })

  it.each([[403, 'forbidden'], [401, 'auth_failed'], [500, 'unreachable']])('a cluster that refuses or fails (%i) is an error, never an empty form', async (code, errorCode) => {
    api.CoreV1Api.listNamespacedSecret.mockRejectedValue(Object.assign(new Error('x'), { code }))
    expect(await readDeployOptions(input, 'team')).toEqual({ ok: false, errorCode })
    api.CoreV1Api.listNamespacedSecret.mockResolvedValue({ items: [] })
    lbMock.mockRejectedValue(Object.assign(new Error('x'), { code }))
    expect(await readDeployOptions(input)).toEqual({ ok: false, errorCode })
  })

  it('a credential that builds no client is a configuration error', async () => {
    built.ok = false
    expect(await readDeployOptions(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})
