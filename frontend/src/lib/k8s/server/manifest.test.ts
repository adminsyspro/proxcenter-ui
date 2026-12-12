import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = { read: vi.fn(), replace: vi.fn(), patch: vi.fn(), resource: vi.fn() }
vi.mock('@kubernetes/client-node', async (orig) => ({
  ...(await orig<typeof import('@kubernetes/client-node')>()),
  KubernetesObjectApi: { makeApiClient: () => api },
}))
vi.mock('./client', () => ({ buildKubeClient: () => ({ ok: true, kc: {} }) }))
vi.mock('./customResources', () => ({
  parseCustomKind: (k: string) => (k.startsWith('cr:') ? { group: 'metallb.io', version: 'v1beta1', plural: 'ipaddresspools' } : null),
  listCrds: async () => ({ ok: true, value: { crds: [{ group: 'metallb.io', plural: 'ipaddresspools', kind: 'IPAddressPool' }] } }),
}))

import { applyManifest, editableObject, parseObjects, readManifest, refOfKind } from './manifest'

const input: any = { clusterId: 'c1', credentialVersion: 1 }
const apiError = (code: number, message = 'x') => Object.assign(new Error(message), { code, body: JSON.stringify({ message }) })
const deploy = (replicas: number, rv = '7') => ({
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'web', namespace: 'shop', uid: 'u1', resourceVersion: rv, creationTimestamp: '2026-12-08T00:00:00Z', managedFields: [{ manager: 'kubectl' }] },
  spec: { replicas }, status: { readyReplicas: replicas },
})

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset()
  api.resource.mockResolvedValue({ namespaced: true })
})

describe('the YAML to edit', () => {
  it('drops status, managed fields and server-set identity, keeps resourceVersion', () => {
    const o = editableObject(deploy(2))
    expect(o).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop', resourceVersion: '7' }, spec: { replicas: 2 } })
  })

  it('shows a Secret\'s text values under stringData, binary ones stay in data', () => {
    const o = editableObject({ kind: 'Secret', metadata: { name: 's' }, data: { password: Buffer.from('p4ss').toString('base64'), blob: Buffer.from([0, 255, 1]).toString('base64') } })
    expect(o.stringData).toEqual({ password: 'p4ss' })
    expect(o.data).toEqual({ blob: Buffer.from([0, 255, 1]).toString('base64') })
  })

  it('reads an explorer kind or a custom one', async () => {
    api.read.mockResolvedValue(deploy(2))
    const r = await readManifest(input, 'deployment', 'shop', 'web')
    expect(api.read).toHaveBeenCalledWith({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' } })
    expect(r.value?.yaml).toContain('replicas: 2')
    expect(r.value?.yaml).not.toContain('managedFields')
    expect(await refOfKind(input, 'cr:metallb.io/v1beta1/ipaddresspools')).toEqual({ apiVersion: 'metallb.io/v1beta1', kind: 'IPAddressPool' })
    expect(await refOfKind(input, 'nope')).toBeNull()
  })
})

describe('parseObjects', () => {
  it('reads documents and Lists, and says what is wrong', () => {
    expect(parseObjects('apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\n---\n---\napiVersion: v1\nkind: List\nitems:\n- {apiVersion: v1, kind: ConfigMap, metadata: {name: b}}\n'))
      .toMatchObject({ ok: true, value: [{ metadata: { name: 'a' } }, { metadata: { name: 'b' } }] })
    expect(parseObjects('a: [1, 2')).toMatchObject({ ok: false, error: 'invalid_yaml' })
    expect(parseObjects('kind: ConfigMap\nmetadata: {name: a}')).toEqual({ ok: false, error: 'not_an_object' })
    expect(parseObjects('x'.repeat(1024 * 1024 + 1))).toEqual({ ok: false, error: 'too_large' })
  })
})

describe('applyManifest', () => {
  const edited = 'apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web, namespace: shop, resourceVersion: "7"}\nspec: {replicas: 3}\n'

  it('edits one object: dry run with what changes, replaced as written, as proxcenter', async () => {
    api.read.mockResolvedValue(deploy(2))
    api.replace.mockResolvedValue(deploy(3, '8'))
    const r = await applyManifest(input, edited, { mode: 'edit', dryRun: true, expect: { kind: 'Deployment', namespace: 'shop', name: 'web' } })
    expect(api.replace).toHaveBeenCalledWith(expect.objectContaining({ kind: 'Deployment' }), undefined, 'All', 'proxcenter')
    const res = r.value!.results[0]
    expect(res).toMatchObject({ kind: 'Deployment', name: 'web', namespace: 'shop', action: 'update' })
    expect(res.before).toContain('replicas: 2')
    expect(res.after).toContain('replicas: 3')
    expect(res.after).not.toContain('resourceVersion')
  })

  it('a dry run never returns the values of a Secret: the keys, and which ones change', async () => {
    const b64 = (v: string) => Buffer.from(v).toString('base64')
    const secret = (data: Record<string, string>, rv = '7') => ({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'db', namespace: 'shop', resourceVersion: rv }, type: 'Opaque', data })
    // The identity alone is enough to ask for the object as it is: nothing may come back.
    api.read.mockResolvedValue(secret({ password: b64('hunter2-current'), user: b64('admin-user'), blob: '/wD+' }))
    api.patch.mockResolvedValue(secret({ password: b64('hunter2-current'), user: b64('admin-user'), blob: '/wD+' }, '8'))
    const same = await applyManifest(input, 'apiVersion: v1\nkind: Secret\nmetadata: {name: db, namespace: shop}\n', { mode: 'import', dryRun: true })
    const unchanged = same.value!.results[0]
    expect(unchanged.action).toBe('unchanged')
    for (const leak of ['hunter2-current', 'admin-user', b64('hunter2-current'), '/wD+']) {
      expect(`${unchanged.before}${unchanged.after}`).not.toContain(leak)
    }
    expect(unchanged.before).toContain('password: "[redacted]"')
    expect(unchanged.before).toContain('blob: "[redacted]"')

    // A change still reads as an update, and says which key moved, without either value.
    api.patch.mockResolvedValue(secret({ password: b64('hunter3-new'), user: b64('admin-user'), blob: '/wD+', added: b64('fresh-value') }, '9'))
    const moved = await applyManifest(input, 'apiVersion: v1\nkind: Secret\nmetadata: {name: db, namespace: shop}\nstringData: {password: hunter3-new, added: fresh-value}\n', { mode: 'import', dryRun: true })
    const update = moved.value!.results[0]
    expect(update.action).toBe('update')
    for (const leak of ['hunter2-current', 'hunter3-new', 'fresh-value', 'admin-user']) {
      expect(`${update.before}${update.after}`).not.toContain(leak)
    }
    expect(update.after).toContain('password: "[redacted, changed]"')
    expect(update.after).toContain('added: "[redacted]"')
    expect(update.after).toContain('user: "[redacted]"')
    expect(update.before).not.toContain('added')
  })

  it('refuses another object than the one edited, or several', async () => {
    expect(await applyManifest(input, edited, { mode: 'edit', dryRun: true, expect: { kind: 'Deployment', namespace: 'shop', name: 'api' } })).toEqual({ ok: false, errorCode: 'other_object' })
    expect(await applyManifest(input, `${edited}---\n${edited}`, { mode: 'edit', dryRun: true })).toEqual({ ok: false, errorCode: 'not_one_object' })
    expect(api.replace).not.toHaveBeenCalled()
  })

  it('says an edit was refused because the object changed meanwhile', async () => {
    api.read.mockResolvedValue(deploy(2, '9'))
    api.replace.mockRejectedValue(apiError(409, 'the object has been modified'))
    const r = await applyManifest(input, edited, { mode: 'edit', dryRun: false })
    expect(r.value!.results[0]).toMatchObject({ action: 'failed', error: 'conflict', message: 'the object has been modified' })
  })

  it('imports documents server-side: created or changed, the namespace given to namespaced ones only', async () => {
    api.read.mockImplementation(async (o: any) => {
      if (o.metadata.name === 'web') return deploy(2)
      throw apiError(404)
    })
    api.resource.mockImplementation(async (_v: string, kind: string) => ({ namespaced: kind !== 'Namespace' }))
    api.patch.mockImplementation(async (o: any) => (o.kind === 'Deployment' ? deploy(2) : o))
    const text = 'apiVersion: v1\nkind: Namespace\nmetadata: {name: team}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: cfg}\ndata: {a: b}\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web, namespace: shop}\nspec: {replicas: 2}\n'
    const r = await applyManifest(input, text, { mode: 'import', dryRun: false, namespace: 'team' })
    expect(r.value!.results.map(x => [x.kind, x.namespace ?? '', x.action])).toEqual([['Namespace', '', 'create'], ['ConfigMap', 'team', 'create'], ['Deployment', 'shop', 'unchanged']])
    expect(api.patch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ConfigMap', metadata: { name: 'cfg', namespace: 'team' } }), undefined, undefined, 'proxcenter', true, 'application/apply-patch+yaml')
    expect(r.value!.results[0].before).toBeUndefined()
  })

  it('reports an object the cluster refuses without stopping the others', async () => {
    api.read.mockRejectedValue(apiError(404))
    api.patch.mockRejectedValueOnce(apiError(422, 'spec.replicas: Invalid value')).mockResolvedValueOnce({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'b' } })
    const r = await applyManifest(input, 'apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: a}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: b}\n', { mode: 'import', dryRun: true, namespace: 'shop' })
    expect(r.value!.results.map(x => [x.name, x.action, x.message ?? ''])).toEqual([['a', 'failed', 'spec.replicas: Invalid value'], ['b', 'create', '']])
  })

  it('creates the namespaces of an import first, and a dry run counts on them for what goes in them', async () => {
    api.read.mockRejectedValue(apiError(404))
    api.patch.mockImplementation(async (o: any) => {
      if (o.kind === 'ConfigMap') throw apiError(404, 'namespaces "team" not found')
      return o
    })
    const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: cfg, namespace: team}\n---\napiVersion: v1\nkind: Namespace\nmetadata: {name: team}\n'
    const r = await applyManifest(input, text, { mode: 'import', dryRun: true })
    expect(r.value!.results.map(x => [x.kind, x.action, !!x.pendingNamespace])).toEqual([['Namespace', 'create', false], ['ConfigMap', 'create', true]])
    const other = await applyManifest(input, 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: cfg, namespace: elsewhere}\n', { mode: 'import', dryRun: true })
    expect(other.value!.results[0]).toMatchObject({ action: 'failed', error: 'not_found' })
  })
})

describe('applyManifest for a project member', () => {
  const ns = new Set(['web-prod'])
  const deployment = (namespace?: string) => `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n${namespace ? `  namespace: ${namespace}\n` : ''}spec:\n  replicas: 1\n`

  it('applies namespaced objects of its namespaces, the import namespace counting for those with none', async () => {
    api.read.mockRejectedValue(apiError(404))
    api.patch.mockResolvedValue({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'web-prod' } })
    const r = await applyManifest({} as any, deployment(), { mode: 'import', dryRun: true, namespace: 'web-prod', namespaces: ns })
    expect(r.ok).toBe(true)
    expect(api.patch).toHaveBeenCalled()
  })

  it('applies nothing whose pod breaks the baseline Pod Security level, and says what breaks it', async () => {
    api.resource.mockResolvedValue({ namespaced: true })
    const privileged = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: pt-priv\n  namespace: web-prod\nspec:\n  hostPID: true\n  containers:\n  - name: pause\n    image: registry.k8s.io/pause:3.10\n'
    expect(await applyManifest({} as any, privileged, { mode: 'import', dryRun: true, namespaces: ns }))
      .toEqual({ ok: false, errorCode: 'pod_security', message: 'Pod/pt-priv: hostPID' })
    const hostDisk = `${deployment('web-prod')}  template:\n    spec:\n      containers:\n      - name: web\n        image: nginx\n      volumes:\n      - name: root\n        hostPath: { path: / }\n`
    expect((await applyManifest({} as any, hostDisk, { mode: 'import', dryRun: false, namespaces: ns })).errorCode).toBe('pod_security')
    expect(api.patch).not.toHaveBeenCalled()
    expect(api.replace).not.toHaveBeenCalled()
  })

  it('leaves the Pod Security check to the cluster for a manager (no project namespaces)', async () => {
    api.read.mockRejectedValue(apiError(404))
    api.resource.mockResolvedValue({ namespaced: true })
    api.patch.mockResolvedValue({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'debug', namespace: 'ops' } })
    const debug = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: debug\n  namespace: ops\nspec:\n  hostNetwork: true\n  containers:\n  - name: c\n    image: busybox\n'
    expect((await applyManifest({} as any, debug, { mode: 'import', dryRun: true })).ok).toBe(true)
  })

  it('applies nothing when one object leaves them: another namespace, none, or a cluster-wide kind', async () => {
    const binding = 'apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata:\n  name: take-over\nroleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin }\n'
    api.resource.mockImplementation(async (_v: string, kind: string) => ({ namespaced: kind !== 'ClusterRoleBinding' }))
    const mixed = await applyManifest({} as any, `${deployment('web-prod')}---\n${binding}`, { mode: 'import', dryRun: false, namespaces: ns })
    expect(mixed).toEqual({ ok: false, errorCode: 'out_of_project', message: 'ClusterRoleBinding/take-over' })
    expect((await applyManifest({} as any, deployment('kube-system'), { mode: 'import', dryRun: true, namespaces: ns })).errorCode).toBe('out_of_project')
    expect((await applyManifest({} as any, deployment(), { mode: 'edit', dryRun: true, namespaces: ns })).errorCode).toBe('out_of_project')
    api.resource.mockResolvedValue(null)
    expect((await applyManifest({} as any, deployment('web-prod'), { mode: 'import', dryRun: true, namespaces: ns })).errorCode).toBe('out_of_project')
    expect(api.patch).not.toHaveBeenCalled()
    expect(api.replace).not.toHaveBeenCalled()
  })

  it('applies only the kinds a project may write: no kind a cluster controller acts on with its own rights', async () => {
    // Written with ProxCenter's cluster credential: a HelmChart (k3s, RKE2) or a
    // Flux Kustomization in its namespace would be run by a cluster-admin controller.
    const doc = (apiVersion: string, kind: string) => `apiVersion: ${apiVersion}\nkind: ${kind}\nmetadata: {name: x, namespace: web-prod}\n`
    for (const [apiVersion, kind] of [
      ['helm.cattle.io/v1', 'HelmChart'], ['helm.cattle.io/v1', 'HelmChartConfig'],
      ['kustomize.toolkit.fluxcd.io/v1', 'Kustomization'], ['helm.toolkit.fluxcd.io/v2', 'HelmRelease'], ['argoproj.io/v1alpha1', 'Application'],
      ['rbac.authorization.k8s.io/v1', 'Role'], ['rbac.authorization.k8s.io/v1', 'RoleBinding'],
      ['v1', 'ResourceQuota'], ['v1', 'LimitRange'],
      // A built-in kind name under another group is another kind.
      ['evil.example/v1', 'Deployment'],
    ]) {
      for (const mode of ['import', 'edit'] as const) {
        const r = await applyManifest({} as any, doc(apiVersion, kind), { mode, dryRun: false, namespaces: ns, ...(mode === 'edit' ? { expect: { kind, namespace: 'web-prod', name: 'x' } } : {}) })
        expect(r, `${apiVersion} ${kind} ${mode}`).toEqual({ ok: false, errorCode: 'out_of_project', message: `${kind}/x` })
      }
    }
    expect(api.patch).not.toHaveBeenCalled()
    expect(api.replace).not.toHaveBeenCalled()
    expect(api.read).not.toHaveBeenCalled()

    // What a project lives on still goes through.
    api.read.mockRejectedValue(apiError(404))
    api.patch.mockImplementation(async (o: any) => o)
    for (const [apiVersion, kind] of [['v1', 'Pod'], ['apps/v1', 'Deployment'], ['apps/v1', 'StatefulSet'], ['apps/v1', 'DaemonSet'], ['batch/v1', 'Job'], ['batch/v1', 'CronJob'],
      ['autoscaling/v2', 'HorizontalPodAutoscaler'], ['policy/v1', 'PodDisruptionBudget'], ['v1', 'Service'], ['networking.k8s.io/v1', 'Ingress'], ['networking.k8s.io/v1', 'NetworkPolicy'],
      ['v1', 'ConfigMap'], ['v1', 'Secret'], ['v1', 'PersistentVolumeClaim'], ['v1', 'ServiceAccount']]) {
      const r = await applyManifest({} as any, doc(apiVersion, kind), { mode: 'import', dryRun: true, namespaces: ns })
      expect(r.ok, `${apiVersion} ${kind}`).toBe(true)
    }
  })
})
