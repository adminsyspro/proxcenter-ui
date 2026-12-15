import { describe, it, expect } from 'vitest'
import { parseAllDocuments, stringify } from 'yaml'
import {
  applyToDeployment, emptyEnv, emptyForm, emptyPort, emptyProbe, firstErrorTab, fromDeployment, joinCommand, managedBy, objectNames,
  quotaAsk, quotaCountsRequests, quotaRoom, quotaShortfall, replicasOf, splitCommand, tabOf, toObjects, validateForm,
  DEFAULT_REQUESTS, MAX_ROWS, NAME_MAX, type DeployForm, type QuotaUse,
} from './deployment'
import { baselineBreach } from '../podSecurity/baseline'
import { parseObjects } from '../server/manifest'

const web = (over: Partial<DeployForm> = {}): DeployForm => ({ ...emptyForm('team'), name: 'web', image: 'nginx:1.29-alpine', replicas: '2', ...over })
const port = (containerPort: string, over: Partial<ReturnType<typeof emptyPort>> = {}) => ({ ...emptyPort(), containerPort, ...over })
const byKind = (objects: any[], kind: string) => objects.find(o => o.kind === kind)

describe('validateForm', () => {
  it('accepts the smallest application: a name, a namespace, an image', () => {
    expect(validateForm(web())).toEqual({})
  })

  it('an empty form asks for its name, namespace and image', () => {
    expect(validateForm(emptyForm())).toEqual({ name: 'required', namespace: 'required', image: 'required' })
  })

  it.each([
    ['Web', 'name'], ['1web', 'name'], ['web-', 'name'], ['we_b', 'name'], ['a'.repeat(NAME_MAX + 1), 'nameTooLong'],
  ])('refuses the name %s (%s)', (name, code) => {
    expect(validateForm(web({ name })).name).toBe(code)
  })

  it('a name as long as allowed leaves room for the names made from it', () => {
    const name = 'a'.repeat(NAME_MAX)
    expect(validateForm(web({ name }))).toEqual({})
    expect(objectNames(name).claim.length).toBeLessThanOrEqual(63)
    expect(objectNames(name).secret.length).toBeLessThanOrEqual(63)
  })

  it('refuses a namespace, an image, a pull secret and replicas that Kubernetes would', () => {
    expect(validateForm(web({ namespace: 'Team' })).namespace).toBe('namespace')
    expect(validateForm(web({ image: 'nginx latest' })).image).toBe('image')
    expect(validateForm(web({ pullSecret: 'Reg_Cred' })).pullSecret).toBe('objectName')
    for (const replicas of ['', '-1', '1.5', '101', 'two']) expect(validateForm(web({ replicas })).replicas).toBe('replicas')
    expect(validateForm(web({ replicas: '0' }))).toEqual({})
  })

  it('ports: a number in range, once per protocol, a name Kubernetes takes', () => {
    const errors = validateForm(web({ ports: [port(''), port('0'), port('80'), port('80'), port('80', { protocol: 'UDP' }), port('81', { name: 'HTTP' }), port('82', { name: 'web' }), port('83', { name: 'web' }), port('84', { name: '8080' }), port('85', { servicePort: '70000' })] }))
    expect(errors).toEqual({
      'ports.0.containerPort': 'required', 'ports.1.containerPort': 'port', 'ports.3.containerPort': 'portDuplicate',
      'ports.5.name': 'portName', 'ports.7.name': 'portNameDuplicate', 'ports.8.name': 'portName', 'ports.9.servicePort': 'port',
    })
  })

  it('a Service needs a port, and a type the caller may ask for', () => {
    expect(validateForm(web({ service: { enabled: true, type: 'ClusterIP' } })).service).toBe('serviceNeedsPort')
    const exposed = web({ ports: [port('80')], service: { enabled: true, type: 'NodePort' } })
    expect(validateForm(exposed, { serviceTypes: ['ClusterIP', 'LoadBalancer'] }).service).toBe('serviceType')
    expect(validateForm(exposed, { serviceTypes: ['ClusterIP', 'NodePort'] })).toEqual({})
    expect(validateForm(exposed)).toEqual({})
  })

  it('an Ingress needs the Service, a host name, a path, and a host for its certificate', () => {
    const base = web({ ports: [port('80')], service: { enabled: true, type: 'ClusterIP' } })
    const ingress = (over: Partial<DeployForm['ingress']>) => ({ ...base, ingress: { ...base.ingress, enabled: true, ...over } })
    expect(validateForm(ingress({ host: 'web.lab.test' }))).toEqual({})
    expect(validateForm(ingress({ host: '*.lab.test' }))).toEqual({})
    expect(validateForm(ingress({}))).toEqual({})
    expect(validateForm(ingress({ host: 'Web_lab' }))['ingress.host']).toBe('host')
    expect(validateForm(ingress({ path: 'app' }))['ingress.path']).toBe('path')
    expect(validateForm(ingress({ tlsSecret: 'web-tls' }))['ingress.tlsSecret']).toBe('tlsNeedsHost')
    expect(validateForm(ingress({ host: 'web.lab.test', tlsSecret: 'Web_TLS' }))['ingress.tlsSecret']).toBe('objectName')
    expect(validateForm(ingress({ className: 'Nginx!' }))['ingress.className']).toBe('objectName')
    expect(validateForm({ ...ingress({}), service: { enabled: false, type: 'ClusterIP' } }).ingress).toBe('ingressNeedsService')
  })

  it('variables: a name once, a reference and its key, a value for a new Secret', () => {
    const env = [
      { ...emptyEnv(), name: '' }, { ...emptyEnv(), name: '1BAD NAME' }, { ...emptyEnv(), name: 'LOG', value: 'info' }, { ...emptyEnv(), name: 'LOG' },
      { ...emptyEnv(), name: 'A', source: 'configMap' as const }, { ...emptyEnv(), name: 'B', source: 'secret' as const, ref: 'Bad_Ref', key: 'a b' },
      { ...emptyEnv(), name: 'C', source: 'secret' as const, ref: 'db', key: 'password' }, { ...emptyEnv(), name: 'D', source: 'newSecret' as const },
    ]
    expect(validateForm(web({ env }))).toEqual({
      'env.0.name': 'required', 'env.1.name': 'envName', 'env.3.name': 'envDuplicate',
      'env.4.ref': 'required', 'env.4.key': 'required', 'env.5.ref': 'objectName', 'env.5.key': 'envName', 'env.7.value': 'required',
    })
  })

  it('a volume: a size, an absolute mount path that is not the root', () => {
    const volume = (over: Partial<DeployForm['volume']>) => web({ volume: { enabled: true, storageClass: '', size: '1Gi', mountPath: '/data', ...over } })
    expect(validateForm(volume({}))).toEqual({})
    expect(validateForm(volume({ size: '0Gi' }))['volume.size']).toBe('size')
    expect(validateForm(volume({ size: '10' }))['volume.size']).toBe('size')
    expect(validateForm(volume({ mountPath: '' }))['volume.mountPath']).toBe('required')
    for (const mountPath of ['data', '/', '/a:b']) expect(validateForm(volume({ mountPath }))['volume.mountPath']).toBe('mountPath')
    expect(validateForm(volume({ storageClass: 'Fast SSD' }))['volume.storageClass']).toBe('objectName')
    // Off, or an edit (the volume is not written): nothing of it is checked.
    expect(validateForm(web({ volume: { enabled: false, storageClass: '', size: '', mountPath: '' } }))).toEqual({})
    expect(validateForm(volume({ mountPath: '' }), { edit: true })).toEqual({})
  })

  it('resources: quantities, a limit at or above its request, requests where a quota counts them', () => {
    const resources = (r: Partial<DeployForm['resources']>) => web({ resources: { cpuRequest: '', memoryRequest: '', cpuLimit: '', memoryLimit: '', ...r } })
    expect(validateForm(resources({ cpuRequest: '100m', memoryRequest: '128Mi', cpuLimit: '0.5', memoryLimit: '1Gi' }))).toEqual({})
    expect(validateForm(resources({ cpuRequest: 'lots', memoryRequest: '12 Mo', cpuLimit: '0', memoryLimit: '0Mi' }))).toEqual({
      'resources.cpuRequest': 'cpu', 'resources.memoryRequest': 'memory', 'resources.cpuLimit': 'cpu', 'resources.memoryLimit': 'memory',
    })
    expect(validateForm(resources({ cpuRequest: '500m', cpuLimit: '250m', memoryRequest: '1Gi', memoryLimit: '512Mi' }))).toEqual({
      'resources.cpuLimit': 'limitBelowRequest', 'resources.memoryLimit': 'limitBelowRequest',
    })
    expect(validateForm(resources({}), { requestsRequired: true })).toEqual({ 'resources.cpuRequest': 'requestsRequired', 'resources.memoryRequest': 'requestsRequired' })
    expect(validateForm(resources({}))).toEqual({})
  })

  it('probes: a port (number or name), a path, a command, whole seconds', () => {
    const probe = (p: Partial<DeployForm['readiness']>) => web({ readiness: { ...emptyProbe(), ...p } })
    expect(validateForm(probe({ type: 'http', path: '/healthz', port: '8080', initialDelaySeconds: '5', periodSeconds: '10' }))).toEqual({})
    expect(validateForm(probe({ type: 'tcp', port: 'http' }))).toEqual({})
    expect(validateForm(probe({ type: 'exec', command: 'cat /tmp/ready' }))).toEqual({})
    expect(validateForm(probe({ type: 'http', path: 'healthz', port: '' }))).toEqual({ 'readiness.path': 'path', 'readiness.port': 'required' })
    expect(validateForm(probe({ type: 'tcp', port: '70000' }))['readiness.port']).toBe('probePort')
    expect(validateForm(probe({ type: 'exec', command: '  ' }))['readiness.command']).toBe('probeCommand')
    expect(validateForm(probe({ type: 'exec', command: 'sh -c "exit 0' }))['readiness.command']).toBe('probeCommand')
    expect(validateForm(probe({ type: 'tcp', port: '80', initialDelaySeconds: '-1', periodSeconds: '0' }))).toEqual({ 'readiness.initialDelaySeconds': 'seconds', 'readiness.periodSeconds': 'seconds' })
    expect(validateForm(web({ liveness: { ...emptyProbe(), type: 'tcp', port: '' } }))['liveness.port']).toBe('required')
  })

  it('bounds the rows', () => {
    const many = web({ ports: Array.from({ length: MAX_ROWS + 1 }, (_, i) => port(String(1000 + i))), env: Array.from({ length: MAX_ROWS + 1 }, (_, i) => ({ ...emptyEnv(), name: `V${i}` })) })
    expect(validateForm(many)).toEqual({ ports: 'tooMany', env: 'tooMany' })
  })

  it('an edit does not check the Service, the Ingress nor the volume it does not write', () => {
    const form = web({ service: { enabled: true, type: 'NodePort' }, ingress: { enabled: true, className: '', host: 'Bad Host', path: 'x', tlsSecret: '' } })
    expect(validateForm(form, { edit: true, serviceTypes: ['ClusterIP'] })).toEqual({})
  })

  it('tabOf and firstErrorTab name the tab to show', () => {
    expect(tabOf('name')).toBe('general')
    expect(tabOf('ports.0.containerPort')).toBe('network')
    expect(tabOf('ingress.host')).toBe('network')
    expect(tabOf('env.2.key')).toBe('environment')
    expect(tabOf('volume.size')).toBe('storage')
    expect(tabOf('resources.cpuLimit')).toBe('resources')
    expect(tabOf('liveness.port')).toBe('health')
    expect(firstErrorTab({})).toBeNull()
    expect(firstErrorTab({ 'liveness.port': 'required', 'env.0.name': 'required' })).toBe('environment')
    expect(firstErrorTab({ 'volume.size': 'size', image: 'image' })).toBe('general')
  })
})

describe('splitCommand / joinCommand', () => {
  it('splits on spaces, quotes keep them', () => {
    expect(splitCommand('cat /tmp/ready')).toEqual(['cat', '/tmp/ready'])
    expect(splitCommand('  sh   -c "test -f /tmp/ready && echo ok"  ')).toEqual(['sh', '-c', 'test -f /tmp/ready && echo ok'])
    expect(splitCommand("echo 'a b' \"\"")).toEqual(['echo', 'a b', ''])
    expect(splitCommand('')).toEqual([])
    expect(splitCommand('sh -c "open')).toBeNull()
  })

  it('joins back what it splits, and gives up on an argument holding both quotes', () => {
    for (const argv of [['cat', '/tmp/ready'], ['sh', '-c', 'test -f /tmp/ready && echo ok'], ['echo', ''], ['echo', "it's"], ['echo', 'say "hi"']]) {
      expect(splitCommand(joinCommand(argv)!)).toEqual(argv)
    }
    expect(joinCommand(['echo', `both ' and "`])).toBeNull()
  })
})

describe('toObjects', () => {
  it('the smallest application is one Deployment, selected by its name label', () => {
    const objects = toObjects(web())
    expect(objects).toEqual([{
      apiVersion: 'apps/v1', kind: 'Deployment',
      metadata: { name: 'web', namespace: 'team', labels: { 'app.kubernetes.io/name': 'web', 'app.kubernetes.io/managed-by': 'proxcenter' } },
      spec: {
        replicas: 2,
        selector: { matchLabels: { 'app.kubernetes.io/name': 'web' } },
        template: {
          metadata: { labels: { 'app.kubernetes.io/name': 'web', 'app.kubernetes.io/managed-by': 'proxcenter' } },
          spec: { containers: [{ name: 'web', image: 'nginx:1.29-alpine' }] },
        },
      },
    }])
  })

  const full = (): DeployForm => web({
    pullSecret: 'registry-cred',
    ports: [port('8080', { name: 'http', servicePort: '80' }), port('9090')],
    service: { enabled: true, type: 'LoadBalancer' },
    ingress: { enabled: true, className: 'traefik', host: 'web.lab.test', path: '/', tlsSecret: 'web-tls' },
    env: [
      { ...emptyEnv(), name: 'LOG_LEVEL', value: 'info' },
      { ...emptyEnv(), name: 'COLOR', source: 'configMap', ref: 'web-config', key: 'color' },
      { ...emptyEnv(), name: 'DB_PASSWORD', source: 'secret', ref: 'db', key: 'password' },
      { ...emptyEnv(), name: 'API_TOKEN', source: 'newSecret', value: 's3cr3t-value' },
    ],
    volume: { enabled: true, storageClass: 'proxmox-cephstoragepool', size: '2Gi', mountPath: '/data' },
    resources: { cpuRequest: '100m', memoryRequest: '128Mi', cpuLimit: '500m', memoryLimit: '256Mi' },
    readiness: { ...emptyProbe(), type: 'http', path: '/healthz', port: '8080', initialDelaySeconds: '3', periodSeconds: '5' },
    liveness: { ...emptyProbe(), type: 'exec', command: 'sh -c "test -f /tmp/alive"' },
  })

  it('a full form writes its Secret and claim first, then the Deployment, the Service and the Ingress', () => {
    expect(validateForm(full())).toEqual({})
    const objects = toObjects(full())
    expect(objects.map(o => `${o.kind}/${o.metadata.name}`)).toEqual(['Secret/web-env', 'PersistentVolumeClaim/web-data', 'Deployment/web', 'Service/web', 'Ingress/web'])
    for (const o of objects) {
      expect(o.metadata.namespace).toBe('team')
      expect(o.metadata.labels).toEqual({ 'app.kubernetes.io/name': 'web', 'app.kubernetes.io/managed-by': 'proxcenter' })
    }
    expect(byKind(objects, 'Secret')).toMatchObject({ type: 'Opaque', stringData: { API_TOKEN: 's3cr3t-value' } })
    expect(byKind(objects, 'PersistentVolumeClaim').spec).toEqual({ accessModes: ['ReadWriteOnce'], storageClassName: 'proxmox-cephstoragepool', resources: { requests: { storage: '2Gi' } } })
    const d = byKind(objects, 'Deployment')
    expect(d.spec.template.spec.imagePullSecrets).toEqual([{ name: 'registry-cred' }])
    expect(d.spec.template.spec.volumes).toEqual([{ name: 'data', persistentVolumeClaim: { claimName: 'web-data' } }])
    expect(d.spec.template.spec.containers).toEqual([{
      name: 'web', image: 'nginx:1.29-alpine',
      ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { containerPort: 9090, protocol: 'TCP' }],
      env: [
        { name: 'LOG_LEVEL', value: 'info' },
        { name: 'COLOR', valueFrom: { configMapKeyRef: { name: 'web-config', key: 'color' } } },
        { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } },
        { name: 'API_TOKEN', valueFrom: { secretKeyRef: { name: 'web-env', key: 'API_TOKEN' } } },
      ],
      resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
      readinessProbe: { httpGet: { path: '/healthz', port: 8080 }, initialDelaySeconds: 3, periodSeconds: 5 },
      livenessProbe: { exec: { command: ['sh', '-c', 'test -f /tmp/alive'] } },
      volumeMounts: [{ name: 'data', mountPath: '/data' }],
    }])
    expect(byKind(objects, 'Service').spec).toEqual({
      type: 'LoadBalancer', selector: { 'app.kubernetes.io/name': 'web' },
      ports: [{ name: 'http', port: 80, targetPort: 8080, protocol: 'TCP' }, { name: 'tcp-9090', port: 9090, targetPort: 9090, protocol: 'TCP' }],
    })
    expect(byKind(objects, 'Ingress').spec).toEqual({
      ingressClassName: 'traefik',
      tls: [{ hosts: ['web.lab.test'], secretName: 'web-tls' }],
      rules: [{ host: 'web.lab.test', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'web', port: { number: 80 } } } }] } }],
    })
  })

  it('a volume means one replica, replaced and never rolled: a Proxmox volume attaches to one node', () => {
    const d = byKind(toObjects(full()), 'Deployment')
    expect(replicasOf(full())).toBe(1)
    expect(d.spec.replicas).toBe(1)
    expect(d.spec.strategy).toEqual({ type: 'Recreate' })
    expect(byKind(toObjects(web()), 'Deployment').spec.strategy).toBeUndefined()
  })

  it('where the caller may not open ports on the nodes, its LoadBalancer is written without them', () => {
    const form = web({ ports: [port('80')], service: { enabled: true, type: 'LoadBalancer' } })
    expect(byKind(toObjects(form, { noNodePorts: true }), 'Service').spec).toEqual({
      type: 'LoadBalancer', allocateLoadBalancerNodePorts: false, selector: { 'app.kubernetes.io/name': 'web' }, ports: [{ port: 80, targetPort: 80, protocol: 'TCP' }],
    })
    expect(byKind(toObjects(form), 'Service').spec.allocateLoadBalancerNodePorts).toBeUndefined()
    // It is about the LoadBalancer only: a ClusterIP has no node port to close.
    expect(byKind(toObjects({ ...form, service: { enabled: true, type: 'ClusterIP' } }, { noNodePorts: true }), 'Service').spec.allocateLoadBalancerNodePorts).toBeUndefined()
  })

  it('a single unnamed port gives a Service port without a name; an Ingress without host matches every host', () => {
    const form = web({ ports: [port('80', { protocol: 'UDP' })], service: { enabled: true, type: 'ClusterIP' }, ingress: { enabled: true, className: '', host: '', path: '/app', tlsSecret: '' } })
    const objects = toObjects(form)
    expect(byKind(objects, 'Service').spec.ports).toEqual([{ port: 80, targetPort: 80, protocol: 'UDP' }])
    expect(byKind(objects, 'Ingress').spec).toEqual({ rules: [{ http: { paths: [{ path: '/app', pathType: 'Prefix', backend: { service: { name: 'web', port: { number: 80 } } } }] } }] })
  })

  it('no Ingress without its Service, no claim nor Secret unless asked', () => {
    const form = web({ ports: [port('80')], ingress: { enabled: true, className: '', host: 'web.lab.test', path: '/', tlsSecret: '' } })
    expect(toObjects(form).map(o => o.kind)).toEqual(['Deployment'])
  })

  it('probes: a named port stays a name, a TCP probe carries its timing only when given', () => {
    const d = byKind(toObjects(web({ readiness: { ...emptyProbe(), type: 'tcp', port: 'http' }, liveness: { ...emptyProbe(), type: 'tcp', port: '80', periodSeconds: '20' } })), 'Deployment')
    expect(d.spec.template.spec.containers[0].readinessProbe).toEqual({ tcpSocket: { port: 'http' } })
    expect(d.spec.template.spec.containers[0].livenessProbe).toEqual({ tcpSocket: { port: 80 }, periodSeconds: 20 })
  })

  it('nothing the form writes breaks the baseline Pod Security level, and its YAML is what the apply reads', () => {
    const objects = toObjects(full())
    for (const o of objects) expect(baselineBreach(o)).toBeNull()
    const yaml = objects.map(o => stringify(o, { lineWidth: 0 })).join('---\n')
    const parsed = parseObjects(yaml)
    expect('value' in parsed && parsed.value).toEqual(objects)
    expect(parseAllDocuments(yaml)).toHaveLength(5)
  })
})

/** A Deployment as Kubernetes hands it back, with what the form does not show. */
const live = () => ({
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'api', namespace: 'team', resourceVersion: '4242', labels: { app: 'api', tier: 'backend' }, annotations: { 'deployment.kubernetes.io/revision': '7' } },
  spec: {
    replicas: 3, revisionHistoryLimit: 10, progressDeadlineSeconds: 600,
    selector: { matchLabels: { app: 'api' } },
    strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: 0 } },
    template: {
      metadata: { labels: { app: 'api' }, annotations: { 'prometheus.io/scrape': 'true' } },
      spec: {
        serviceAccountName: 'api', terminationGracePeriodSeconds: 45, nodeSelector: { disk: 'ssd' },
        securityContext: { runAsNonRoot: true, fsGroup: 2000 },
        imagePullSecrets: [{ name: 'registry-cred' }],
        containers: [{
          name: 'api', image: 'ghcr.io/acme/api:1.4.2', imagePullPolicy: 'IfNotPresent', args: ['--port=8080'],
          ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { containerPort: 9100, protocol: 'TCP' }],
          env: [
            { name: 'LOG_LEVEL', value: 'info' },
            { name: 'COLOR', valueFrom: { configMapKeyRef: { name: 'api-config', key: 'color', optional: true } } },
            { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } },
          ],
          resources: { requests: { cpu: '100m', memory: '128Mi', 'ephemeral-storage': '1Gi' }, limits: { memory: '256Mi', 'nvidia.com/gpu': '1' } },
          readinessProbe: { httpGet: { path: '/ready', port: 'http', scheme: 'HTTPS', httpHeaders: [{ name: 'X-Probe', value: '1' }] }, initialDelaySeconds: 5, periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 6, successThreshold: 1 },
          livenessProbe: { exec: { command: ['sh', '-c', 'test -f /tmp/alive'] }, periodSeconds: 30, timeoutSeconds: 1, failureThreshold: 3, successThreshold: 1 },
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
          terminationMessagePath: '/dev/termination-log',
        }],
      },
    },
  },
})

describe('fromDeployment', () => {
  it('reads the first container into the form', () => {
    const { form, locks, managedBy: owner, claim } = fromDeployment(live())
    expect(form).toMatchObject({
      name: 'api', namespace: 'team', image: 'ghcr.io/acme/api:1.4.2', pullSecret: 'registry-cred', replicas: '3',
      ports: [{ name: 'http', containerPort: '8080', protocol: 'TCP', servicePort: '' }, { name: '', containerPort: '9100', protocol: 'TCP', servicePort: '' }],
      env: [
        { name: 'LOG_LEVEL', source: 'value', value: 'info', ref: '', key: '' },
        { name: 'COLOR', source: 'configMap', value: '', ref: 'api-config', key: 'color' },
        { name: 'DB_PASSWORD', source: 'secret', value: '', ref: 'db', key: 'password' },
      ],
      resources: { cpuRequest: '100m', memoryRequest: '128Mi', cpuLimit: '', memoryLimit: '256Mi' },
      readiness: { type: 'http', path: '/ready', port: 'http', initialDelaySeconds: '5', periodSeconds: '10' },
      liveness: { type: 'exec', command: 'sh -c "test -f /tmp/alive"', periodSeconds: '30', initialDelaySeconds: '' },
    })
    expect(locks).toEqual({ network: false, env: false, health: false, pullSecret: false, volumes: false, containers: 1, initContainers: 0 })
    expect(owner).toBeNull()
    expect(claim).toBeNull()
    expect(validateForm(form, { edit: true })).toEqual({})
  })

  it('what the form cannot show is locked, never guessed', () => {
    const o = live()
    const c: any = o.spec.template.spec.containers[0]
    c.ports.push({ containerPort: 53, protocol: 'SCTP' })
    c.env.push({ name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } })
    c.readinessProbe = { grpc: { port: 9000 } }
    ;(o.spec.template.spec as any).imagePullSecrets.push({ name: 'other' })
    ;(o.spec.template.spec as any).initContainers = [{ name: 'init', image: 'busybox' }]
    o.spec.template.spec.containers.push({ name: 'sidecar', image: 'envoy' } as any)
    ;(o.spec.template.spec as any).volumes = [{ name: 'cache', emptyDir: {} }]
    const { form, locks } = fromDeployment(o)
    expect(locks).toEqual({ network: true, env: true, health: true, pullSecret: true, volumes: true, containers: 2, initContainers: 1 })
    expect(form.ports).toEqual([])
    expect(form.env).toEqual([])
    expect(form.readiness.type).toBe('none')
  })

  it.each([
    ['a host port', (c: any) => { c.ports[0].hostPort = 8080 }, 'network'],
    ['envFrom', (c: any) => { c.envFrom = [{ configMapRef: { name: 'all' } }] }, 'env'],
    ['a resource reference', (c: any) => { c.env.push({ name: 'CPU', valueFrom: { resourceFieldRef: { resource: 'limits.cpu' } } }) }, 'env'],
    ['two handlers on a probe', (c: any) => { c.livenessProbe.tcpSocket = { port: 80 } }, 'health'],
    ['a command the form cannot write on one line', (c: any) => { c.livenessProbe.exec.command = ['echo', `' and "`] }, 'health'],
  ])('locks on %s', (_label, change, lock) => {
    const o = live()
    change(o.spec.template.spec.containers[0])
    expect(fromDeployment(o).locks[lock as 'network' | 'env' | 'health']).toBe(true)
  })

  it('shows the one claim the form writes, mounted in the first container', () => {
    const o = live()
    ;(o.spec.template.spec as any).volumes = [{ name: 'data', persistentVolumeClaim: { claimName: 'api-data' } }]
    ;(o.spec.template.spec.containers[0] as any).volumeMounts = [{ name: 'data', mountPath: '/data' }]
    const r = fromDeployment(o)
    expect(r.claim).toBe('api-data')
    expect(r.locks.volumes).toBe(false)
    expect(r.form.volume).toMatchObject({ enabled: true, mountPath: '/data' })
  })

  it('an object with nothing in it reads as an empty form', () => {
    const { form, locks } = fromDeployment({})
    expect(form).toEqual({ ...emptyForm(), replicas: '1' })
    expect(locks.containers).toBe(0)
  })

  it('says who else writes the Deployment', () => {
    const labelled = (labels: Record<string, string>, annotations: Record<string, string> = {}) => ({ metadata: { labels, annotations } })
    expect(managedBy(labelled({ 'app.kubernetes.io/managed-by': 'Helm' }))).toBe('helm')
    expect(managedBy(labelled({}, { 'meta.helm.sh/release-name': 'web' }))).toBe('helm')
    expect(managedBy(labelled({ 'kustomize.toolkit.fluxcd.io/name': 'apps' }))).toBe('flux')
    expect(managedBy(labelled({ 'helm.toolkit.fluxcd.io/name': 'web', 'app.kubernetes.io/managed-by': 'Helm' }))).toBe('flux')
    expect(managedBy(labelled({ 'argocd.argoproj.io/instance': 'web' }))).toBe('argocd')
    expect(managedBy(labelled({}, { 'argocd.argoproj.io/tracking-id': 'web:apps/Deployment:team/web' }))).toBe('argocd')
    expect(managedBy(labelled({ 'app.kubernetes.io/managed-by': 'proxcenter' }))).toBeNull()
    expect(managedBy({})).toBeNull()
  })
})

describe('applyToDeployment', () => {
  it('an untouched form gives back the Deployment exactly as it was read', () => {
    const o = live()
    const { form, locks } = fromDeployment(o)
    expect(applyToDeployment(o, form, locks)).toEqual(o)
    // And so does what the form itself wrote.
    const written = toObjects(web({ ports: [port('80')], env: [{ ...emptyEnv(), name: 'A', value: '1' }], resources: { cpuRequest: '50m', memoryRequest: '64Mi', cpuLimit: '', memoryLimit: '' }, readiness: { ...emptyProbe(), type: 'tcp', port: '80' } }))[0]
    const again = fromDeployment(written)
    expect(applyToDeployment(written, again.form, again.locks)).toEqual(written)
  })

  it('changes what the form changed and nothing else', () => {
    const o = live()
    const { form, locks } = fromDeployment(o)
    form.image = 'ghcr.io/acme/api:1.5.0'
    form.replicas = '5'
    form.pullSecret = ''
    form.ports = [form.ports[0], { ...emptyPort(), containerPort: '9200', protocol: 'UDP' }]
    form.env = [form.env[0], { ...form.env[1] }, { ...emptyEnv(), name: 'NEW', value: 'x' }]
    form.resources = { cpuRequest: '200m', memoryRequest: '', cpuLimit: '1', memoryLimit: '512Mi' }
    form.readiness = { ...form.readiness, path: '/healthz', periodSeconds: '' }
    form.liveness = emptyProbe()
    const out = applyToDeployment(o, form, locks)
    const c = out.spec.template.spec.containers[0]
    expect(out.spec.replicas).toBe(5)
    expect(c.image).toBe('ghcr.io/acme/api:1.5.0')
    expect(out.spec.template.spec.imagePullSecrets).toBeUndefined()
    expect(c.ports).toEqual([{ name: 'http', containerPort: 8080, protocol: 'TCP' }, { containerPort: 9200, protocol: 'UDP' }])
    // The untouched entry keeps what the form does not show (optional); the third one is gone, a new one is written.
    expect(c.env).toEqual([{ name: 'LOG_LEVEL', value: 'info' }, { name: 'COLOR', valueFrom: { configMapKeyRef: { name: 'api-config', key: 'color', optional: true } } }, { name: 'NEW', value: 'x' }])
    expect(c.resources).toEqual({ requests: { cpu: '200m', 'ephemeral-storage': '1Gi' }, limits: { cpu: '1', memory: '512Mi', 'nvidia.com/gpu': '1' } })
    expect(c.readinessProbe).toEqual({ httpGet: { path: '/healthz', port: 'http', scheme: 'HTTPS', httpHeaders: [{ name: 'X-Probe', value: '1' }] }, initialDelaySeconds: 5, timeoutSeconds: 2, failureThreshold: 6, successThreshold: 1 })
    expect(c.livenessProbe).toBeUndefined()
    // Everything the form does not hold is as it was.
    const untouched = (x: any) => { const cp = JSON.parse(JSON.stringify(x)); delete cp.spec.replicas; const k = cp.spec.template.spec.containers[0]; for (const f of ['image', 'ports', 'env', 'resources', 'readinessProbe', 'livenessProbe']) delete k[f]; delete cp.spec.template.spec.imagePullSecrets; return cp }
    expect(untouched(out)).toEqual(untouched(o))
    expect(out.metadata.resourceVersion).toBe('4242')
    expect(out.spec.selector).toEqual({ matchLabels: { app: 'api' } })
    // The object read is not changed in place.
    expect(o.spec.replicas).toBe(3)
  })

  it('a probe changes kind without keeping the old handler', () => {
    const o = live()
    const { form, locks } = fromDeployment(o)
    form.readiness = { ...form.readiness, type: 'tcp', port: '8080' }
    const c = applyToDeployment(o, form, locks).spec.template.spec.containers[0]
    expect(c.readinessProbe).toEqual({ tcpSocket: { port: 8080 }, initialDelaySeconds: 5, periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 6, successThreshold: 1 })
  })

  it('leaves alone what is locked, and the other containers', () => {
    const o = live()
    const c0: any = o.spec.template.spec.containers[0]
    c0.ports[0].hostPort = 8080
    c0.envFrom = [{ configMapRef: { name: 'all' } }]
    c0.readinessProbe = { grpc: { port: 9000 } }
    ;(o.spec.template.spec as any).imagePullSecrets.push({ name: 'other' })
    o.spec.template.spec.containers.push({ name: 'sidecar', image: 'envoy:1' } as any)
    const { form, locks } = fromDeployment(o)
    form.image = 'ghcr.io/acme/api:2.0.0'
    form.pullSecret = ''
    const out = applyToDeployment(o, form, locks)
    const expected = JSON.parse(JSON.stringify(o))
    expected.spec.template.spec.containers[0].image = 'ghcr.io/acme/api:2.0.0'
    expect(out).toEqual(expected)
  })

  it('a variable kept in a new Secret is not written by an edit; a Deployment without a container is left as it is', () => {
    const o = live()
    const { form, locks } = fromDeployment(o)
    form.env = [...form.env, { ...emptyEnv(), name: 'TOKEN', source: 'newSecret', value: 'v' }]
    expect(applyToDeployment(o, form, locks).spec.template.spec.containers[0].env).toEqual(o.spec.template.spec.containers[0].env)
    const bare = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'x' } }
    expect(applyToDeployment(bare, emptyForm(), fromDeployment(bare).locks)).toEqual({ ...bare, spec: { replicas: 1 } })
  })

  it('emptying the resources of a container that had none leaves none', () => {
    const o = live()
    delete (o.spec.template.spec.containers[0] as any).resources
    const { form, locks } = fromDeployment(o)
    expect(applyToDeployment(o, form, locks).spec.template.spec.containers[0].resources).toBeUndefined()
  })
})

describe('quota', () => {
  const quotas: QuotaUse[] = [
    { name: 'proxcenter-quota', hard: { 'requests.cpu': '1', 'requests.memory': '1Gi', pods: '10' }, used: { 'requests.cpu': '400m', 'requests.memory': '512Mi', pods: '4' } },
    { name: 'team-extra', hard: { cpu: '500m', 'limits.memory': '4Gi' }, used: { cpu: '250m' } },
  ]

  it('the room left is the tightest of the namespace\'s quotas', () => {
    const room = quotaRoom(quotas)
    expect(room.cpu).toBeCloseTo(0.25)
    expect(room.memory).toBe(512 * 2 ** 20)
    expect(room.pods).toBe(6)
    expect(quotaRoom([])).toEqual({ cpu: null, memory: null, pods: null })
    expect(quotaRoom([{ name: 'q', hard: { pods: 'many' }, used: {} }]).pods).toBeNull()
    expect(quotaRoom([{ name: 'q', hard: { pods: '2' }, used: { pods: '5' } }]).pods).toBe(0)
  })

  it('says whether requests are counted', () => {
    expect(quotaCountsRequests(quotas)).toBe(true)
    expect(quotaCountsRequests([{ name: 'q', hard: { pods: '5' }, used: {} }])).toBe(false)
    expect(quotaCountsRequests([])).toBe(false)
  })

  it('an application asks for its replicas times its requests, one replica with a volume', () => {
    const form = web({ replicas: '3', resources: { cpuRequest: '100m', memoryRequest: '128Mi', cpuLimit: '', memoryLimit: '' } })
    expect(quotaAsk(form).cpu).toBeCloseTo(0.3)
    expect(quotaAsk(form).memory).toBe(3 * 128 * 2 ** 20)
    expect(quotaAsk(form).pods).toBe(3)
    expect(quotaAsk({ ...form, volume: { ...form.volume, enabled: true } }).pods).toBe(1)
    expect(quotaAsk({ ...form, replicas: 'x', resources: { ...form.resources, cpuRequest: 'lots' } })).toEqual({ cpu: 0, memory: 0, pods: 0 })
  })

  it('names what goes over, counts only what an edit adds, and takes exactly the room left', () => {
    const room = { cpu: 0.3, memory: 512 * 2 ** 20, pods: 2 }
    const form = (replicas: string, cpu = '100m', memory = '128Mi') => web({ replicas, resources: { cpuRequest: cpu, memoryRequest: memory, cpuLimit: '', memoryLimit: '' } })
    expect(quotaShortfall(form('2'), room)).toEqual([])
    expect(quotaShortfall(form('3'), room)).toEqual(['pods'])
    expect(quotaShortfall(form('2', '200m', '512Mi'), room)).toEqual(['cpu', 'memory'])
    expect(quotaShortfall(form('3', '100m', '64Mi'), { cpu: 0.3, memory: null, pods: null })).toEqual([])
    expect(quotaShortfall(form('4'), room, { cpu: 0.2, memory: 256 * 2 ** 20, pods: 2 })).toEqual([])
    expect(quotaShortfall(form('5'), room, { cpu: 0.2, memory: 256 * 2 ** 20, pods: 2 })).toEqual(['pods'])
    expect(quotaShortfall(form('50'), { cpu: null, memory: null, pods: null })).toEqual([])
  })

  it('the requests proposed are the ones ProxCenter gives a container that sets none', () => {
    expect(DEFAULT_REQUESTS).toEqual({ cpu: '100m', memory: '128Mi' })
  })
})
