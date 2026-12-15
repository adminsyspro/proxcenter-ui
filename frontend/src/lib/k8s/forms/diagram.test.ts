import { describe, it, expect } from 'vitest'
import { emptyEnv, emptyForm, emptyPort, emptyProbe, type DeployForm } from './deployment'
import type { DeployOptions } from './options'
import { actionsOf, buildDiagram, partOfPath, partsOf, quotaLines, refAction } from './diagram'

const web = (over: Partial<DeployForm> = {}): DeployForm => ({ ...emptyForm('shop'), name: 'web', image: 'nginx:1.29', replicas: '2', ...over })
const port = (containerPort: string, servicePort = '') => ({ ...emptyPort(), containerPort, servicePort })
const OPTIONS: DeployOptions = {
  storageClasses: [{ name: 'proxmox-ceph', isDefault: true, provisioner: 'csi.proxmox.sinextra.dev', proxmox: true }, { name: 'local-path', isDefault: false, provisioner: 'rancher.io/local-path', proxmox: false }],
  ingressClasses: [{ name: 'nginx', isDefault: false }, { name: 'traefik', isDefault: true }],
  loadBalancer: true,
  serviceTypes: ['ClusterIP', 'LoadBalancer'],
  namespace: { name: 'shop', configMaps: [], secrets: [], pullSecrets: [], tlsSecrets: [], truncated: false, quotas: [{ name: 'proxcenter-quota', hard: { 'requests.cpu': '1', 'requests.memory': '1Gi', pods: '10' }, used: { 'requests.cpu': '400m', 'requests.memory': '320Mi', pods: '3' } }] },
}
const present = (f: DeployForm, edit = false, claim: string | null = null) => partsOf(buildDiagram({ form: f, edit, claim })).map(({ id, part }) => `${id}:${part.present}`)

describe('buildDiagram', () => {
  it('a new application: the Deployment, the other parts dashed, the namespace it goes in', () => {
    expect(present(web())).toEqual(['ingress:false', 'service:false', 'deployment:true', 'volume:false'])
    const d = buildDiagram({ form: web() })
    expect(d.namespace).toBe('shop')
    expect(d.quota).toEqual([])
    expect(d.deployment).toMatchObject({ tab: 'general', name: 'web', image: 'nginx:1.29', replicas: 2, requests: { cpu: '', memory: '' }, probes: { readiness: 'none', liveness: 'none' } })
    expect(d.links).toEqual({ ingressToService: '', serviceToPods: '', podsToVolume: '' })
    expect(d.refs).toEqual([])
  })

  it('a full application: what each part says, and what goes along each link', () => {
    const f = web({
      replicas: '3',
      ports: [port('8080', '80'), port('9090')],
      service: { enabled: true, type: 'LoadBalancer' },
      ingress: { enabled: true, className: '', host: 'web.lab.test', path: '', tlsSecret: 'web-tls' },
      volume: { enabled: true, storageClass: '', size: '2Gi', mountPath: '/data' },
      resources: { cpuRequest: '100m', memoryRequest: '128Mi', cpuLimit: '', memoryLimit: '256Mi' },
      readiness: { ...emptyProbe(), type: 'http', port: '8080' },
    })
    const d = buildDiagram({ form: f, options: OPTIONS })
    // The cluster's default class is the one the Ingress and the volume get.
    expect(d.ingress).toMatchObject({ present: true, host: 'web.lab.test', path: '/', className: 'traefik', tls: true })
    expect(d.service).toMatchObject({ present: true, type: 'LoadBalancer', port: '80' })
    // A volume means one replica, whatever was typed.
    expect(d.deployment).toMatchObject({ replicas: 1, requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '', memory: '256Mi' }, probes: { readiness: 'http', liveness: 'none' } })
    expect(d.volume).toMatchObject({ present: true, name: 'web-data', size: '2Gi', className: 'proxmox-ceph', proxmox: true, mountPath: '/data' })
    expect(d.links).toEqual({ ingressToService: ':80', serviceToPods: ':8080', podsToVolume: '/data' })
    expect(d.quota).toEqual([
      { resource: 'requests.cpu', measure: 'cpu', used: '400m', hard: '1' },
      { resource: 'requests.memory', measure: 'memory', used: '320Mi', hard: '1Gi' },
      { resource: 'pods', measure: 'pods', used: '3', hard: '10' },
    ])
  })

  it('a class picked is shown as picked, and whether it is the Proxmox one', () => {
    const f = web({ volume: { enabled: true, storageClass: 'local-path', size: '1Gi', mountPath: '/d' }, service: { enabled: true, type: 'ClusterIP' }, ingress: { enabled: true, className: 'nginx', host: '', path: '/app', tlsSecret: '' } })
    const d = buildDiagram({ form: f, options: OPTIONS })
    expect(d.volume).toMatchObject({ className: 'local-path', proxmox: false })
    expect(d.ingress).toMatchObject({ className: 'nginx', host: '', path: '/app', tls: false })
    // Without the lists (not read yet), no class is guessed.
    expect(buildDiagram({ form: { ...f, volume: { ...f.volume, storageClass: '' }, ingress: { ...f.ingress, className: '' } } })).toMatchObject({ volume: { className: '', proxmox: false }, ingress: { className: '' } })
  })

  it('a link says nothing while one of its ends is missing, or its port is not typed', () => {
    const svcOnly = buildDiagram({ form: web({ ports: [port('80')], service: { enabled: true, type: 'ClusterIP' } }) })
    expect(svcOnly.links).toEqual({ ingressToService: '', serviceToPods: ':80', podsToVolume: '' })
    expect(buildDiagram({ form: web({ service: { enabled: true, type: 'ClusterIP' } }) }).links.serviceToPods).toBe('')
    // The form writes no Ingress without its Service: the box stays dashed.
    expect(present(web({ ingress: { enabled: true, className: '', host: 'a.b', path: '/', tlsSecret: '' } }))[0]).toBe('ingress:false')
  })

  it('replicas still to type read as unknown', () => {
    expect(buildDiagram({ form: { ...web(), replicas: 'x' } }).deployment.replicas).toBeNull()
    expect(buildDiagram({ form: { ...web(), replicas: '0' } }).deployment.replicas).toBe(0)
  })

  it('the ConfigMaps and Secrets the Deployment reads, each once, the Secret it creates first', () => {
    const env = [
      { ...emptyEnv(), name: 'A', source: 'configMap' as const, ref: 'app-config', key: 'a' },
      { ...emptyEnv(), name: 'B', source: 'configMap' as const, ref: 'app-config', key: 'b' },
      { ...emptyEnv(), name: 'C', source: 'secret' as const, ref: 'db', key: 'password' },
      { ...emptyEnv(), name: 'D', source: 'newSecret' as const, value: 'v' },
      { ...emptyEnv(), name: 'E', source: 'secret' as const, ref: '', key: '' },
      { ...emptyEnv(), name: 'F', value: 'plain' },
    ]
    expect(buildDiagram({ form: web({ env, pullSecret: 'registry-cred' }) }).refs).toEqual([
      { kind: 'secret', name: 'web-env', created: true, use: 'env' },
      { kind: 'configmap', name: 'app-config', created: false, use: 'env' },
      { kind: 'secret', name: 'db', created: false, use: 'env' },
      { kind: 'secret', name: 'registry-cred', created: false, use: 'pull' },
    ])
    // Before the name is typed, the Secret to create still shows.
    expect(buildDiagram({ form: { ...web({ env }), name: '' } }).refs[0].name).toBe('…-env')
  })

  it('an edit draws the Deployment and its volume only, never a Secret to create', () => {
    const f = web({ service: { enabled: true, type: 'NodePort' }, env: [{ ...emptyEnv(), name: 'X', source: 'newSecret', value: 'v' }] })
    expect(present(f, true)).toEqual(['deployment:true'])
    const withClaim = buildDiagram({ form: { ...f, volume: { ...f.volume, enabled: true, mountPath: '/data' } }, edit: true, claim: 'api-data' })
    expect(partsOf(withClaim).map(({ id, part }) => [id, part.name])).toEqual([['deployment', 'web'], ['volume', 'api-data']])
    expect(withClaim.volume).toMatchObject({ present: true, size: '', className: '', mountPath: '/data' })
    expect(withClaim.links.podsToVolume).toBe('/data')
    expect(withClaim.refs).toEqual([])
  })

  it('marks the parts whose settings hold an error, and the Deployment when the quota is short', () => {
    const errs = (paths: string[], shortfall = false) => partsOf(buildDiagram({ form: web(), errorPaths: paths, shortfall })).filter(({ part }) => part.error).map(({ id }) => id)
    expect(errs([])).toEqual([])
    expect(errs(['ingress.host'])).toEqual(['ingress'])
    expect(errs(['ports.0.containerPort', 'service'])).toEqual(['service'])
    expect(errs(['volume.size', 'image'])).toEqual(['deployment', 'volume'])
    expect(errs(['env.0.name', 'resources.cpuLimit', 'liveness.port'])).toEqual(['deployment'])
    expect(errs([], true)).toEqual(['deployment'])
    expect(partOfPath('readiness.path')).toBe('deployment')
  })
})

describe('quotaLines', () => {
  it('one line per thing counted, from the first quota that counts it, requests first', () => {
    expect(quotaLines([
      { name: 'other', hard: { cpu: '4', 'count/pods': '50' }, used: { cpu: '1' } },
      { name: 'proxcenter-quota', hard: { 'requests.cpu': '1', 'requests.memory': '1Gi' }, used: {} },
    ])).toEqual([
      { resource: 'cpu', measure: 'cpu', used: '1', hard: '4' },
      { resource: 'requests.memory', measure: 'memory', used: '0', hard: '1Gi' },
      { resource: 'count/pods', measure: 'pods', used: '0', hard: '50' },
    ])
    expect(quotaLines([])).toEqual([])
  })
})

describe('what applying does to each part', () => {
  const f = web({ ports: [port('80')], service: { enabled: true, type: 'ClusterIP' }, volume: { enabled: true, storageClass: '', size: '1Gi', mountPath: '/d' } })
  const d = buildDiagram({ form: f })
  const results = [
    { kind: 'Secret', name: 'web-env', action: 'create' as const },
    { kind: 'PersistentVolumeClaim', name: 'web-data', action: 'create' as const },
    { kind: 'Deployment', name: 'web', action: 'update' as const },
    { kind: 'Service', name: 'web', action: 'unchanged' as const },
    { kind: 'Service', name: 'other', action: 'failed' as const },
  ]

  it('finds each part in the review by kind and name', () => {
    expect(actionsOf(d, results)).toEqual({ service: 'unchanged', deployment: 'update', volume: 'create' })
    expect(actionsOf(d, [])).toEqual({})
  })

  it('says what becomes of the Secret it creates, and nothing for one it only reads', () => {
    expect(refAction({ kind: 'secret', name: 'web-env', created: true, use: 'env' }, results)).toBe('create')
    expect(refAction({ kind: 'secret', name: 'db', created: false, use: 'env' }, results)).toBeUndefined()
    expect(refAction({ kind: 'secret', name: 'gone-env', created: true, use: 'env' }, results)).toBeUndefined()
  })
})
