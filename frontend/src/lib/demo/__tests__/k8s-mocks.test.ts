import { describe, it, expect } from 'vitest'

import { demoResponse } from '../demo-api'

const call = async (path: string, init?: RequestInit): Promise<{ status: number; body: any }> => {
  const prev = process.env.DEMO_MODE

  process.env.DEMO_MODE = 'true'

  try {
    const res = await demoResponse(new Request(`http://localhost${path}`, init))

    return { status: res?.status ?? 0, body: res ? await res.json() : null }
  } finally {
    process.env.DEMO_MODE = prev
  }
}

const get = async (path: string) => (await call(path)).body
const post = async (path: string, body: unknown) => (await call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).body

const PROD = 'demo-k8s-prod'
const EDGE = 'demo-k8s-edge'
const C = (id: string, sub = '') => `/api/v1/k8s/clusters/${id}${sub}`

describe('Kubernetes demo', () => {
  it('lists the four clusters, each with a health read so no card waits for its first check', async () => {
    const { clusters } = await get('/api/v1/k8s/clusters')

    expect(clusters.map((c: any) => [c.name, c.distro, c.source])).toEqual([
      ['prod-rke2', 'rke2', 'deployed'], ['dev-k3s', 'k3s', 'deployed'], ['ci-kubeadm', 'kubeadm', 'imported'], ['edge-talos', 'talos', 'imported'],
    ])
    for (const c of clusters) {
      expect(typeof c.lastHealthAt).toBe('string')
      expect(c.healthDetail.nodesTotal).toBeGreaterThan(0)
    }
    expect((await get(C(PROD, '?refresh=1'))).health.nodesReady).toBe(12)
  })

  it('answers the cluster overview in the shapes that would crash it otherwise', async () => {
    // computeKpis reads metrics.nodes.length, InfraCard info.bricks and eligibility.unlinked.
    const metrics = await get(C(PROD, '/metrics'))

    expect(metrics.nodes).toHaveLength(12)
    expect(metrics.nodes[0]).toEqual(expect.objectContaining({ cpuUsedMilli: expect.any(Number), memAllocBytes: expect.any(Number) }))
    const infra = await get(C(PROD, '/infra'))

    expect(infra.bricks.map((b: any) => b.brick)).toEqual(['csi', 'metallb'])
    expect(Array.isArray(infra.eligibility.unlinked)).toBe(true)
    expect((await get(C(PROD, '/certificates'))).certificates.map((x: any) => x.id)).toEqual(['apiserver', 'ca', 'client'])
    expect((await get(C(EDGE, '/infra'))).eligibility.unlinked).toEqual(['edge-lyon-cp-1', 'edge-lyon-w-1', 'edge-lyon-w-2'])
  })

  it('finds the problems with the product detection, grouped by workload, in the shape the Problems tab reads', async () => {
    const { problems } = await get('/api/v1/k8s/fleet/problems')

    for (const p of problems) {
      expect(Array.isArray(p.reasons)).toBe(true)
      expect(typeof p.lastSeen).toBe('string')
    }
    const edge = problems.filter((p: any) => p.clusterId === EDGE).map((p: any) => `${p.severity} ${p.kind}/${p.name} ${p.reasons.join('+')}`).sort()

    expect(edge).toEqual([
      'critical deployment/sensor-gateway crashLoop+workloadDegraded',
      'critical deployment/video-analytics imagePull+workloadDegraded',
      `critical job/firmware-sync-${edge.find((x: string) => x.includes('firmware'))!.split('firmware-sync-')[1].split(' ')[0]} jobFailed+podFailed`,
      'warning cert/apiserver certExpiring',
      'warning node/edge-lyon-w-2 nodePressure',
    ].sort())
    expect(problems.filter((p: any) => p.clusterId === PROD).map((p: any) => `${p.severity} ${p.name} ${p.reason}`)).toEqual(['warning reporting-batch restarting'])
    // A preview environment short of CPU: a warning, not a red cluster.
    expect(problems.filter((p: any) => p.clusterId === 'demo-k8s-dev').map((p: any) => `${p.severity} ${p.namespace}/${p.name} ${p.reasons.join('+')}`)).toEqual(['warning preview-pr-142/storefront unschedulable+workloadDegraded'])
    const { clusters } = await get('/api/v1/k8s/fleet/summary')

    for (const s of clusters) expect(Array.isArray(s.truncated)).toBe(true)
    expect(clusters.find((s: any) => s.clusterId === EDGE)).toEqual(expect.objectContaining({ critical: 3, warning: 2 }))
  })

  it('puts the production nodes on VMs the demo inventory holds, so their graphs and links agree', async () => {
    const { nodes } = await get(C(PROD, '/node-vms'))
    const inventory = (await get('/api/v1/connections/demo-pve-cluster-001/resources')).data

    expect(nodes).toHaveLength(12)
    for (const n of nodes) {
      const vm = inventory.find((g: any) => Number(g.vmid) === n.vmid)

      expect(vm?.name, n.node).toBe(n.node)
      expect(vm.node).toBe(n.pveNode)
      expect(n.type).toBe('qemu')
    }
    expect((await get(C(EDGE, '/node-vms'))).nodes.every((n: any) => n.link === 'none')).toBe(true)
  })

  it('graphs a VM from its own history, not from the Proxmox node it runs on', async () => {
    const vm = '/nodes/pve-node-08/qemu/208'
    const host = '/nodes/pve-node-08'
    const { data } = await post('/api/v1/connections/demo-pve-cluster-001/rrd/batch', { paths: [vm, host], timeframe: 'hour' })

    // A VM's rows carry mem and maxmem (its size, 8 GiB for k8s-master-01), as PVE answers them.
    expect(data[vm].length).toBeGreaterThan(0)
    expect(new Set(data[vm].map((r: any) => r.maxmem))).toEqual(new Set([8 * 2 ** 30]))
    expect(data[vm].every((r: any) => r.mem > 0 && r.mem <= r.maxmem)).toBe(true)
    expect(data[host][0].memtotal).not.toBe(8 * 2 ** 30)
  })

  it('lists resources in the summary keys of the resources route, and opens one in the drawer', async () => {
    const pods = (await get(C(EDGE, '/resources?kind=pod&namespace=edge-apps'))).items
    const crashing = pods.find((p: any) => p.summary.reason === 'CrashLoopBackOff')

    expect(crashing.summary).toEqual(expect.objectContaining({ phase: 'Running', restarts: '23', ready: '0/1' }))
    expect((await get(C(PROD, '/resources?kind=deployment&namespace=shop'))).items.find((d: any) => d.name === 'storefront').summary.ready).toBe('3/3')
    expect((await get(C(PROD, '/resources?kind=hpa'))).items).toEqual([])
    const { detail } = await get(C(EDGE, `/resources?kind=pod&namespace=edge-apps&name=${crashing.name}`))

    expect(detail.containers[0].waiting.reason).toBe('CrashLoopBackOff')
    expect(detail.yaml).toContain('kind: Pod')
    // The drawer translates a section's title as a key of kubernetes.explorer.detail.section.
    const keys = Object.keys((await import('@/messages/en.json')).default.kubernetes.explorer.detail.section)
    const node = (await get(C(PROD, '/resources?kind=node&name=k8s-worker-01'))).detail

    for (const sec of [...detail.sections, ...node.sections]) expect(keys).toContain(sec.title)
  })

  it('answers the drawers and tabs whose shape would crash them', async () => {
    expect(Array.isArray((await get(C(PROD, '/namespaces/shop'))).helmReleases)).toBe(true)
    const releases = (await get(C(PROD, '/helm/releases'))).releases

    expect(releases.every((r: any) => typeof r.status === 'string')).toBe(true)
    expect((await get(C(PROD, '/helm/releases/velero/velero/revisions/1'))).hooks).toEqual([])
    expect(Array.isArray((await get('/api/v1/k8s/registries/demo-reg-harbor/repositories')).items)).toBe(true)
    expect((await get('/api/v1/k8s/registries/demo-reg-harbor/tags?ref=shop/storefront')).items.map((t: any) => t.name)).toContain('4.12.0')
    expect((await get(C(PROD, '/user-access'))).grants).toEqual({ cluster: null, namespaces: {} })
    expect(typeof (await get(C(PROD, '/velero'))).present).toBe('string')
    expect(typeof (await get(C(PROD, '/etcd'))).supported).toBe('boolean')
    const shells = (await post(C(PROD, '/shells'), { pods: [] })).shells

    expect(Object.values(shells)).toContain('none')
  })

  it('draws the topology the view regroups, the nodes on their Proxmox hosts', async () => {
    const t = await get(C(PROD, '/topology?namespace=shop'))

    expect(Array.isArray(t.resources)).toBe(true)
    expect(t.resources.find((r: any) => r.kind === 'ingress' && r.name === 'storefront').subline).toBe('shop.acme.com')
    expect(t.edges).toContainEqual({ source: 'ingress:shop/storefront', target: 'service:shop/storefront', rel: 'routes' })
    expect(t.infra.k8sNodes.filter((n: any) => n.match?.vmid)).toHaveLength(12)
  })

  it('suggests the ingress policy of a workload from the demo traffic, as the product would', async () => {
    const s = await get(C(PROD, '/traffic/policy?namespace=shop&workload=cart'))

    expect(s.name).toBe('pxc-cart-ingress')
    // Istio alone saw the pair: it does not say the port, so every port of the source is allowed.
    expect(s.allowed.map((a: any) => [a.name, a.ports])).toEqual([['storefront', []]])
    expect(s.policy.kind).toBe('NetworkPolicy')
    expect(s.window).toBe('15m')
    // Applying stays a demo refusal, like every other write (the dialog reads it as nothing applied).
    expect((await call(C(PROD, '/traffic/policy'), { method: 'POST', body: '{}' })).body.demo).toBe(true)
  })

  it('answers an unsuggestable workload with the status the real route gives', async () => {
    const missing = await call(C(PROD, '/traffic/policy?namespace=shop&workload=no-such-workload'))
    expect(missing.status).toBe(404)
    expect(missing.body).toEqual({ error: 'not_found' })
  })

  it('fills the integration tabs of prod-rke2 in the shapes they read', async () => {
    expect((await get(C(PROD, '/integrations')))).toEqual({ trivy: true, opencost: true, hubble: false, istio: true })
    expect((await get(C(PROD, '/costs?window=7d&aggregate=namespace'))).pricing.source).toBe('proxcenter')
    expect((await get(C(PROD, '/traffic?window=15m'))).sources).toEqual(['istio'])
    const vulns = (await get(C(PROD, '/vulnerabilities'))).rows

    expect(vulns.every((r: any) => typeof r.workloadKind === 'string')).toBe(true)
    const gitops = await get(C(PROD, '/gitops'))

    expect(gitops.rows.map((r: any) => r.name)).toEqual(['shop', 'payments', 'monitoring', 'reporting'])
    expect(gitops.rows.every((r: any) => Array.isArray(r.actions))).toBe(true)
    const detail = await get(C(PROD, '/gitops/Application/argocd/shop'))

    expect(detail.row.name).toBe('shop')
    expect(detail.resources.length).toBeGreaterThan(0)
    const apps = (await get(C(PROD, '/applications'))).applications

    expect(apps.find((a: any) => a.name === 'storefront')?.source).toBe('argocd')
    expect(apps.find((a: any) => a.name === 'velero')?.source).toBe('helm')
    expect((await get(C(PROD, '/history?period=24h'))).entries.length).toBeGreaterThan(0)
  })

  it('audits each cluster with the product checks: production well scored, the edge poorly', async () => {
    expect((await get('/api/v1/compliance/kubernetes')).clusters).toHaveLength(4)
    const prod = await get(`/api/v1/compliance/kubernetes/${PROD}`)
    const edge = await get(`/api/v1/compliance/kubernetes/${EDGE}`)

    expect(prod.cluster.name).toBe('prod-rke2')
    expect(prod.checks.find((c: any) => c.id === 'k8s_rbac_wildcards').status).toBe('fail')
    expect(prod.summary.score).toBeGreaterThan(edge.summary.score)
    expect(Array.isArray((await get(`/api/v1/compliance/kubernetes/${PROD}/frameworks`)).data)).toBe(true)
  })

  it('answers Settings > Kubernetes with valid provisioning and sweep settings', async () => {
    const { validMonitoringSettings } = await import('@/lib/k8s/monitoringSettings')
    const provision = await get('/api/v1/k8s/settings')

    expect(provision.settings).toEqual(provision.defaults)
    for (const k of ['parallelism', 'applyTimeoutMinutes', 'destroyTimeoutMinutes'] as const) {
      expect(provision.settings[k]).toBeGreaterThanOrEqual(provision.min[k])
      expect(provision.settings[k]).toBeLessThanOrEqual(provision.max[k])
    }
    expect(validMonitoringSettings(await get('/api/v1/k8s/settings/monitoring'))).toBe(true)
  })

  it('fills the Permissions view: cluster admins first, a sensitive namespaced role, and one subject\'s grants', async () => {
    const { subjects } = await get(C(PROD, '/access'))
    const keys = subjects.map((s: any) => s.key)

    expect(subjects[0].clusterAdmin).toBe(true)
    expect(keys).toEqual(expect.arrayContaining(['group:platform-team', 'sa:velero/velero', 'group:team-shop']))
    expect(subjects.find((s: any) => s.key === 'sa:payments/ledger-worker')).toMatchObject({ sensitive: true, clusterAdmin: false })
    expect(subjects.find((s: any) => s.key === 'sa:kube-system/coredns').system).toBe(true)

    const one = await get(C(PROD, '/access?subject=group%3Ateam-shop'))

    expect(one.subject.key).toBe('group:team-shop')
    expect(one.grants).toEqual([expect.objectContaining({ role: { kind: 'ClusterRole', name: 'edit' }, scope: { namespace: 'shop' } })])
  })

  it('answers the kubectl relay dialog and its sessions view in the shapes they read', async () => {
    const relay = await get(C(PROD, '/relay'))
    expect(relay).toMatchObject({ enabled: true, ttlHours: 8, canManage: true, grants: { cluster: 'cluster-admin', namespaces: {} } })
    expect(relay.token.userEmail).toBe('admin@demo.proxcenter.io')
    expect(relay.tokens).toHaveLength(3)
    const active = await get(C(PROD, '/relay/sessions?state=active'))
    expect(active).toMatchObject({ enabled: true, state: 'active', page: 0, total: 3 })
    expect(active.sessions[0].streams.map((s: any) => s.kind)).toEqual(['exec', 'watch'])
    const past = await get(C(PROD, '/relay/sessions?state=past'))
    expect(past.sessions.map((s: any) => s.state)).toEqual(['expired', 'revoked'])
    // Off on the other clusters: nothing to list, the dialog offers to turn it on.
    expect(await get(C(EDGE, '/relay'))).toMatchObject({ enabled: false, token: null, tokens: [] })
    expect((await get(C(EDGE, '/relay/sessions'))).sessions).toEqual([])
  })

  it('the deployment form opens on a demo cluster: its classes, and objects to pick from in a namespace', async () => {
    const cluster = await get(C(PROD, '/deploy-options'))
    expect(cluster).toMatchObject({ loadBalancer: true, serviceTypes: ['ClusterIP', 'NodePort', 'LoadBalancer'], namespace: null })
    expect(cluster.storageClasses[0]).toMatchObject({ isDefault: true, proxmox: true })
    expect(cluster.ingressClasses).toHaveLength(1)
    const ns = (await get(C(PROD, '/deploy-options?namespace=shop'))).namespace
    expect(ns).toMatchObject({ name: 'shop', truncated: false, quotas: [] })
    expect(ns.configMaps[0].keys.length).toBeGreaterThan(0)
    expect(ns.secrets[0].keys.length).toBeGreaterThan(0)
    // The projects view reads how members may expose a Service.
    expect((await get(C(PROD, '/projects'))).memberExposure).toEqual({ nodePort: false, loadBalancer: true })
  })
})
