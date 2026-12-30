import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { parse, parseAllDocuments, stringify } from 'yaml'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { DeployOptions } from '@/lib/k8s/forms/options'
import { DeployAppDialog } from './DeployAppDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const OPTIONS: DeployOptions = {
  storageClasses: [{ name: 'proxmox-ceph', isDefault: true, provisioner: 'csi.proxmox.sinextra.dev', proxmox: true }, { name: 'local-path', isDefault: false, provisioner: 'rancher.io/local-path', proxmox: false }],
  ingressClasses: [{ name: 'traefik', isDefault: true }],
  loadBalancer: true,
  serviceTypes: ['ClusterIP', 'NodePort', 'LoadBalancer'],
  namespace: {
    name: 'shop',
    configMaps: [{ name: 'web-config', keys: ['color', 'size'] }],
    secrets: [{ name: 'db', keys: ['password'] }],
    pullSecrets: ['registry-cred'],
    tlsSecrets: ['web-tls'],
    quotas: [],
    truncated: false,
  },
}
const QUOTA = [{ name: 'proxcenter-quota', hard: { 'requests.cpu': '1', 'requests.memory': '1Gi', pods: '10' }, used: { 'requests.cpu': '800m', 'requests.memory': '256Mi', pods: '2' } }]

type Answer = { status: number; body: unknown }
interface Stub { options?: Answer | ((url: string) => Answer); manifest?: Answer; posts?: Answer[] }

function stub({ options = { status: 200, body: OPTIONS }, manifest = { status: 404, body: { error: 'not_found' } }, posts = [] }: Stub = {}) {
  let n = 0
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    let a: Answer
    if (init?.method === 'POST') a = posts[Math.min(n++, posts.length - 1)]
    else if (url.includes('/deploy-options')) a = typeof options === 'function' ? options(url) : options
    else a = manifest
    return { ok: a.status < 400, status: a.status, json: async () => a.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const posted = (f: ReturnType<typeof stub>) => f.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'POST').map(c => JSON.parse(String((c[1] as RequestInit).body)))
const objectsOf = (yaml: string): any[] => parseAllDocuments(yaml).map((d: { toJS: () => unknown }) => d.toJS())
const created = (kind: string, name: string) => ({ apiVersion: 'v1', kind, namespace: 'shop', name, action: 'create', before: '', after: `kind: ${kind}\n` })

const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } })
const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))
const pick = async (label: string | RegExp, option: string | RegExp) => {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: label }))
  fireEvent.click(await screen.findByRole('option', { name: option }))
}
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement

function open(props: Partial<Parameters<typeof DeployAppDialog>[0]> = {}) {
  const handlers = { onClose: vi.fn(), onApplied: vi.fn(), onOpenYaml: vi.fn() }
  renderWithProviders(<DeployAppDialog clusterId='c1' namespaces={['default', 'shop']} namespace='shop' {...handlers} {...props} />)
  return handlers
}

describe('DeployAppDialog: the diagram', () => {
  const box = (id: string) => screen.getByTestId(`diagram-${id}`)

  it('draws the parts as they are typed, and a click on one opens its tab', async () => {
    stub()
    open()
    await screen.findByTestId('deploy-form')
    // A new application: the Deployment, the other parts dashed and to be added.
    expect(['ingress', 'service', 'deployment', 'volume'].map(id => box(id).dataset.present)).toEqual(['false', 'false', 'true', 'false'])
    expect(box('ingress').textContent).toBe('Ingress')
    expect(within(box('deployment')).getByText('name and image to type')).toBeTruthy()
    // The namespace the application goes in, and one pod drawn.
    expect(screen.getByTestId('diagram-namespace').textContent).toBe('shop')
    expect(screen.getAllByTestId('diagram-pod')).toHaveLength(1)
    // The open tab's box is drawn selected.
    expect(box('deployment').getAttribute('aria-pressed')).toBe('true')
    expect(box('service').getAttribute('aria-pressed')).toBe('false')
    type('Name', 'web')
    type('Image', 'nginx:1.29')
    expect(within(box('deployment')).getByText('web · nginx:1.29')).toBeTruthy()
    expect(within(box('deployment')).getByText('1 replica')).toBeTruthy()
    expect(within(box('deployment')).getByText('no requests')).toBeTruthy()
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '7' } })
    // Up to five pods drawn: four, and the count of the others.
    expect(screen.getAllByTestId('diagram-pod')).toHaveLength(4)
    expect(within(screen.getByTestId('diagram-pods')).getByText('+3')).toBeTruthy()
    // A click on the Service box opens the Network tab, where it is set.
    fireEvent.click(screen.getByRole('button', { name: 'Service: not set. Open the Network tab' }))
    expect(screen.getByTestId('deploy-tab-network')).toBeTruthy()
    expect(box('service').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button('Add a port'))
    type('Port 1: number', '8080')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    await pick('Service type', /LoadBalancer/)
    type('Port 1: Service port', '80')
    expect(box('service').dataset.present).toBe('true')
    expect(within(box('service')).getByText('LoadBalancer')).toBeTruthy()
    expect(within(box('service')).getByText('port 80 · pool address')).toBeTruthy()
    // What goes along each link: the Service's port to the Ingress, the container's to the pods.
    expect(screen.getByText(':8080')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: /Create an Ingress/ }))
    type('Host', 'web.lab.test')
    expect(within(box('ingress')).getByText('web.lab.test')).toBeTruthy()
    expect(within(box('ingress')).getByText('traefik')).toBeTruthy()
    expect(screen.getByText(':80')).toBeTruthy()
    fireEvent.click(box('volume'))
    expect(screen.getByTestId('deploy-tab-storage')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Add a persistent volume' }))
    // No class picked: the volume takes the cluster's default, and says so.
    expect(within(box('volume')).getByText('1Gi')).toBeTruthy()
    // No class picked: the cluster's default, the Proxmox one.
    expect(within(box('volume')).getByText('proxmox-ceph')).toBeTruthy()
    expect(within(box('volume')).getByText('Proxmox')).toBeTruthy()
    await pick('StorageClass', 'local-path')
    expect(within(box('volume')).getByText('local-path')).toBeTruthy()
    expect(within(box('volume')).queryByText('Proxmox')).toBeNull()
  })

  it('lists what the Deployment reads, and marks the part in error once the form is sent', async () => {
    stub()
    open()
    await screen.findByTestId('deploy-form')
    openTab('Environment')
    fireEvent.click(button('Add a variable'))
    type('Variable 1: name', 'DB_PASSWORD')
    await pick('Variable 1: source', 'Secret key')
    await pick('Variable 1: Secret', 'db')
    expect(screen.getAllByTestId('diagram-ref').map(c => c.textContent)).toEqual(['db'])
    // The quota of the namespace, when it has one, is not there: OPTIONS holds none.
    expect(screen.queryByTestId('diagram-quota')).toBeNull()
    openTab('Network')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    fireEvent.click(button('Check'))
    // A Service without a port, the name and image left empty: both parts are drawn in error.
    expect(box('service').dataset.error).toBe('true')
    expect(box('deployment').dataset.error).toBe('true')
    expect(box('ingress').dataset.error).toBeUndefined()
  })

  it('shows in the review what applying does to each part, and is no longer a way to the tabs', async () => {
    stub({ posts: [{ status: 200, body: { results: [
      { apiVersion: 'v1', kind: 'Secret', namespace: 'shop', name: 'web-env', action: 'create', before: '', after: 'x' },
      { apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web', action: 'create', before: '', after: 'x' },
      { apiVersion: 'v1', kind: 'Service', namespace: 'shop', name: 'web', action: 'failed', error: 'forbidden', message: 'no' },
    ] } }] })
    open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    openTab('Network')
    fireEvent.click(button('Add a port'))
    type('Port 1: number', '80')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    openTab('Environment')
    fireEvent.click(button('Add a variable'))
    type('Variable 1: name', 'TOKEN')
    await pick('Variable 1: source', 'New Secret')
    fireEvent.change(screen.getByLabelText('Variable 1: value'), { target: { value: 's3cr3t' } })
    fireEvent.click(button('Check'))
    await screen.findAllByTestId('apply-result')
    expect(within(box('deployment')).getByText('To create')).toBeTruthy()
    expect(within(box('service')).getByText('Refused')).toBeTruthy()
    expect(within(screen.getByTestId('diagram-refs')).getByText('to create')).toBeTruthy()
    expect(box('deployment').tagName).not.toBe('BUTTON')
    expect(screen.queryByRole('button', { name: /Open the .* tab/ })).toBeNull()
  })

  it('an edit draws the Deployment and its volume only', async () => {
    const withClaim = JSON.parse(JSON.stringify(LIVE))
    withClaim.spec.template.spec.volumes = [{ name: 'data', persistentVolumeClaim: { claimName: 'api-data' } }]
    withClaim.spec.template.spec.containers[0].volumeMounts = [{ name: 'data', mountPath: '/data' }]
    stub(editOf(withClaim))
    open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    expect(screen.queryByTestId('diagram-ingress')).toBeNull()
    expect(screen.queryByTestId('diagram-service')).toBeNull()
    expect(within(box('deployment')).getByText('api · ghcr.io/acme/api:1.4.2')).toBeTruthy()
    expect(within(box('volume')).getByText('api-data')).toBeTruthy()
    expect(within(box('volume')).getByText('/data')).toBeTruthy()
    cleanup()
    stub(editOf(LIVE))
    open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    expect(screen.queryByTestId('diagram-volume')).toBeNull()
  })
})

describe('DeployAppDialog: a new application', () => {
  it('writes the Deployment and its Service, shows the dry run, then applies it: the form is the source', async () => {
    const f = stub({ posts: [
      { status: 200, body: { results: [created('Deployment', 'web'), created('Service', 'web')] } },
      { status: 200, body: { results: [{ ...created('Deployment', 'web'), before: undefined, after: undefined }, { ...created('Service', 'web'), before: undefined, after: undefined }] } },
    ] })
    const { onApplied } = open()
    await screen.findByTestId('deploy-form')
    expect(f.mock.calls[0][0]).toBe('/api/v1/k8s/clusters/c1/deploy-options?namespace=shop')
    type('Name', 'Web')
    type('Image', 'nginx:1.29-alpine')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '2' } })
    openTab('Network')
    fireEvent.click(button('Add a port'))
    type('Port 1: number', '80')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    await pick('Service type', /LoadBalancer/)
    type('Port 1: Service port', '8080')
    fireEvent.click(button('Check'))

    const rows = await screen.findAllByTestId('apply-result')
    expect(rows.map(r => r.dataset.action)).toEqual(['create', 'create'])
    const [dry] = posted(f)
    expect(dry).toMatchObject({ mode: 'import', dryRun: true, source: 'form', namespace: 'shop' })
    const [deployment, service] = objectsOf(dry.yaml)
    // The name is lower-cased as typed; the namespace is the one the explorer shows.
    expect(deployment).toMatchObject({ kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' }, spec: { replicas: 2, template: { spec: { containers: [{ image: 'nginx:1.29-alpine', ports: [{ containerPort: 80, protocol: 'TCP' }] }] } } } })
    expect(service).toMatchObject({ kind: 'Service', spec: { type: 'LoadBalancer', ports: [{ port: 8080, targetPort: 80 }] } })

    fireEvent.click(button('Apply'))
    await waitFor(() => expect(onApplied).toHaveBeenCalled())
    expect(posted(f)[1]).toMatchObject({ mode: 'import', dryRun: false, source: 'form', yaml: dry.yaml })
    expect(screen.getByText('Applied.')).toBeTruthy()
    expect(button('Close')).toBeTruthy()
  })

  it('sends nothing while the form is wrong: says what, and opens the first tab to fix', async () => {
    const f = stub()
    open()
    await screen.findByTestId('deploy-form')
    // Nothing is said of an empty field before the form is sent.
    expect(screen.queryByText('Required.')).toBeNull()
    type('Image', 'nginx latest')
    expect(screen.getByText('Not an image reference.')).toBeTruthy()
    openTab('Health')
    fireEvent.click(button('Check'))
    // Back on the first tab with an error, which now also asks for the name.
    expect(screen.getByTestId('deploy-tab-general')).toBeTruthy()
    expect(screen.getByText('Required.')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'General' }).dataset.error).toBe('true')
    expect(screen.getByRole('tab', { name: 'Network' }).dataset.error).toBeUndefined()
    expect(posted(f)).toEqual([])
  })

  it('offers the Service types the cluster serves, and says why one is missing', async () => {
    stub({ options: { status: 200, body: { ...OPTIONS, loadBalancer: false, serviceTypes: ['ClusterIP'] } } })
    open({ memberLimited: true })
    await screen.findByTestId('deploy-form')
    openTab('Network')
    expect((screen.getByRole('checkbox', { name: /Create an Ingress/ }) as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Service type' }))
    expect((await screen.findAllByRole('option')).map(o => o.textContent)).toEqual(['ClusterIP (inside the cluster)'])
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    expect(screen.getByTestId('deploy-no-lb').textContent).toMatch(/nothing on this cluster hands out addresses/)
    expect(screen.getByTestId('deploy-member-types').textContent).toMatch(/lets the members of its projects use/)
    // A Service without a port is said once the form is sent.
    openTab('General')
    type('Name', 'web')
    type('Image', 'nginx')
    fireEvent.click(button('Check'))
    expect(await screen.findByText('A Service needs at least one container port.')).toBeTruthy()
  })

  it('a project member whose cluster closes NodePort gets a LoadBalancer that opens no port on the nodes', async () => {
    const f = stub({ options: { status: 200, body: { ...OPTIONS, serviceTypes: ['ClusterIP', 'LoadBalancer'] } }, posts: [{ status: 200, body: { results: [created('Service', 'web')] } }] })
    open({ memberLimited: true })
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    openTab('Network')
    fireEvent.click(button('Add a port'))
    type('Port 1: number', '80')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    await pick('Service type', /LoadBalancer/)
    fireEvent.click(button('Check'))
    await screen.findByTestId('apply-result')
    expect(objectsOf(posted(f)[0].yaml).find(o => o.kind === 'Service').spec).toMatchObject({ type: 'LoadBalancer', allocateLoadBalancerNodePorts: false })
  })

  it('an Ingress goes with the Service: its class, host and certificate come from the cluster', async () => {
    const f = stub({ posts: [{ status: 200, body: { results: [created('Deployment', 'web')] } }] })
    open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    openTab('Network')
    fireEvent.click(button('Add a port'))
    type('Port 1: number', '80')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Create an Ingress/ }))
    expect(screen.getByRole('combobox', { name: 'Ingress class' }).textContent).toBe('Cluster default (traefik)')
    type('Host', 'Web.Lab.Test')
    await pick('TLS Secret', 'web-tls')
    fireEvent.click(button('Check'))
    await screen.findByTestId('apply-result')
    const ingress = objectsOf(posted(f)[0].yaml).find(o => o.kind === 'Ingress')
    expect(ingress.spec).toEqual({
      tls: [{ hosts: ['web.lab.test'], secretName: 'web-tls' }],
      rules: [{ host: 'web.lab.test', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'web', port: { number: 80 } } } }] } }],
    })
    // Unticking the Service takes the Ingress with it.
    fireEvent.click(button('Back to the form'))
    openTab('Network')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Create a Service in front of these ports' }))
    expect((screen.getByRole('checkbox', { name: /Create an Ingress/ }) as HTMLInputElement).checked).toBe(false)
  })

  it('variables: a value, a key of a ConfigMap, of a Secret, and a new Secret whose value the form never echoes', async () => {
    const f = stub({ posts: [{ status: 200, body: { results: [created('Secret', 'web-env'), created('Deployment', 'web')] } }] })
    open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    openTab('Environment')
    for (let i = 0; i < 4; i++) fireEvent.click(button('Add a variable'))
    type('Variable 1: name', 'LOG_LEVEL')
    type('Variable 1: value', 'info')
    type('Variable 2: name', 'COLOR')
    await pick('Variable 2: source', 'ConfigMap key')
    await pick('Variable 2: ConfigMap', 'web-config')
    await pick('Variable 2: key', 'color')
    type('Variable 3: name', 'DB_PASSWORD')
    await pick('Variable 3: source', 'Secret key')
    await pick('Variable 3: Secret', 'db')
    await pick('Variable 3: key', 'password')
    type('Variable 4: name', 'API_TOKEN')
    await pick('Variable 4: source', 'New Secret')
    const secretInput = screen.getByLabelText('Variable 4: value') as HTMLInputElement
    expect(secretInput.type).toBe('password')
    fireEvent.change(secretInput, { target: { value: 's3cr3t-value' } })
    expect(screen.getByTestId('deploy-new-secret').textContent).toMatch(/new Secret, web-env/)
    // A fifth row left empty is refused, then removed.
    fireEvent.click(button('Add a variable'))
    fireEvent.click(button('Check'))
    expect(screen.getByText('Required.')).toBeTruthy()
    fireEvent.click(button('Remove variable 5'))
    fireEvent.click(button('Check'))
    await screen.findAllByTestId('apply-result')
    const [secret, deployment] = objectsOf(posted(f)[0].yaml)
    expect(secret).toMatchObject({ kind: 'Secret', metadata: { name: 'web-env' }, stringData: { API_TOKEN: 's3cr3t-value' } })
    expect(deployment.spec.template.spec.containers[0].env).toEqual([
      { name: 'LOG_LEVEL', value: 'info' },
      { name: 'COLOR', valueFrom: { configMapKeyRef: { name: 'web-config', key: 'color' } } },
      { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } },
      { name: 'API_TOKEN', valueFrom: { secretKeyRef: { name: 'web-env', key: 'API_TOKEN' } } },
    ])
  })

  it('a volume means one replica: the replicas field says so and the YAML carries it', async () => {
    const f = stub({ posts: [{ status: 200, body: { results: [created('PersistentVolumeClaim', 'web-data')] } }] })
    open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '3' } })
    openTab('Storage')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Add a persistent volume' }))
    expect(screen.getByRole('combobox', { name: 'StorageClass' }).textContent).toBe('Cluster default (proxmox-ceph)')
    expect(screen.getByTestId('deploy-single-replica').textContent).toMatch(/A Proxmox volume attaches to one node at a time/)
    type('Mount path', '/data')
    type('Size', '2Gi')
    openTab('General')
    const replicas = screen.getByRole('spinbutton', { name: 'Replicas' }) as HTMLInputElement
    expect(replicas.value).toBe('1')
    expect(replicas.disabled).toBe(true)
    expect(screen.getByText(/One replica: a persistent volume is attached to it/)).toBeTruthy()
    fireEvent.click(button('Check'))
    await screen.findByTestId('apply-result')
    const [claim, deployment] = objectsOf(posted(f)[0].yaml)
    expect(claim.spec).toEqual({ accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '2Gi' } } })
    expect(deployment.spec).toMatchObject({ replicas: 1, strategy: { type: 'Recreate' } })
  })

  it('no StorageClass on the cluster: a volume cannot be asked for', async () => {
    stub({ options: { status: 200, body: { ...OPTIONS, storageClasses: [] } } })
    open()
    await screen.findByTestId('deploy-form')
    openTab('Storage')
    expect((screen.getByRole('checkbox', { name: 'Add a persistent volume' }) as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByText(/This cluster has no StorageClass/)).toBeTruthy()
  })

  it('in a namespace with a quota: proposes the default requests, shows what is left, and refuses to go over', async () => {
    const f = stub({ options: { status: 200, body: { ...OPTIONS, namespace: { ...OPTIONS.namespace!, quotas: QUOTA } } } })
    open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    openTab('Resources')
    expect((screen.getByRole('textbox', { name: 'CPU request' }) as HTMLInputElement).value).toBe('100m')
    expect((screen.getByRole('textbox', { name: 'Memory request' }) as HTMLInputElement).value).toBe('128Mi')
    expect(screen.getByText(/This namespace has a quota on requests/)).toBeTruthy()
    expect(screen.getByTestId('deploy-quota').textContent).toMatch(/CPU : 0.8 used of 1.*Memory : 256 MB used of 1 GB.*Pods : 2 used of 10/)
    // 0.2 CPU is left: three replicas at 100m go over.
    openTab('General')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '3' } })
    fireEvent.click(button('Check'))
    expect(screen.getByTestId('deploy-tab-resources')).toBeTruthy()
    expect(screen.getByTestId('deploy-quota-shortfall').textContent).toMatch(/asks for more than the namespace's quota still leaves \(CPU\)/)
    expect(posted(f)).toEqual([])
    // Emptying a request there is refused too: the quota would refuse the pod.
    type('CPU request', '')
    expect(screen.getByText('Required: this namespace has a quota on requests.')).toBeTruthy()
  })

  it('probes: an HTTP check proposes the first container port', async () => {
    const f = stub({ posts: [{ status: 200, body: { results: [created('Deployment', 'web')] } }] })
    open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    openTab('Network')
    fireEvent.click(button('Add a port'))
    type('Port 1: number', '8080')
    openTab('Health')
    await pick('Readiness: Check', 'HTTP request')
    expect((screen.getByRole('textbox', { name: 'Readiness: Port' }) as HTMLInputElement).value).toBe('8080')
    type('Readiness: Path', '/healthz')
    await pick('Liveness: Check', 'Command in the container')
    type('Liveness: Command', 'sh -c "test -f /tmp/alive"')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Liveness: Interval (s)' }), { target: { value: '15' } })
    fireEvent.click(button('Check'))
    await screen.findByTestId('apply-result')
    const c = objectsOf(posted(f)[0].yaml)[0].spec.template.spec.containers[0]
    expect(c.readinessProbe).toEqual({ httpGet: { path: '/healthz', port: 8080 } })
    expect(c.livenessProbe).toEqual({ exec: { command: ['sh', '-c', 'test -f /tmp/alive'] }, periodSeconds: 15 })
  })

  it('hands its YAML over to the YAML dialog, once the form is right', async () => {
    stub()
    const { onOpenYaml } = open()
    await screen.findByTestId('deploy-form')
    fireEvent.click(button('View the YAML'))
    expect(onOpenYaml).not.toHaveBeenCalled()
    type('Name', 'web')
    type('Image', 'nginx:1.29')
    fireEvent.click(button('View the YAML'))
    expect(onOpenYaml).toHaveBeenCalledTimes(1)
    expect(objectsOf(onOpenYaml.mock.calls[0][0])[0]).toMatchObject({ kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' } })
    expect(onOpenYaml.mock.calls[0][1]).toBeUndefined()
  })

  it.each([
    ['impersonation_off', undefined, /does not let its users act as themselves/],
    ['member_read_only', undefined, /your role on this cluster is read only/],
    ['service_type', 'Service/web: NodePort', /does not let the members of its projects expose a Service this way\. Refused: Service\/web: NodePort/],
    ['pod_security', 'Deployment/web: hostPID', /baseline Pod Security level.*Deployment\/web: hostPID/],
    ['something_new', undefined, /The operation failed\./],
  ])('says why the apply was refused (%s) and stays on the form', async (code, message, text) => {
    stub({ posts: [{ status: 403, body: { error: code, ...(message ? { message } : {}) } }] })
    const { onApplied } = open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    fireEvent.click(button('Check'))
    expect(await screen.findByText(text)).toBeTruthy()
    expect(screen.getByTestId('deploy-form')).toBeTruthy()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('a refused object in the review leaves nothing to apply', async () => {
    stub({ posts: [{ status: 200, body: { results: [{ apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web', action: 'failed', error: 'forbidden', message: 'deployments.apps is forbidden' }] } }] })
    open()
    await screen.findByTestId('deploy-form')
    type('Name', 'web')
    type('Image', 'nginx')
    fireEvent.click(button('Check'))
    expect(await screen.findByText('deployments.apps is forbidden')).toBeTruthy()
    expect(button('Apply').disabled).toBe(true)
  })

  it('proposes the namespace shown, else "default", else the first one; another namespace reads its own lists', async () => {
    const f = stub()
    open({ namespace: undefined, namespaces: ['team-a', 'default', 'team-b'] })
    await screen.findByTestId('deploy-form')
    expect(screen.getByRole('combobox', { name: 'Namespace' }).textContent).toBe('default')
    await pick('Namespace', 'team-b')
    await waitFor(() => expect(f.mock.calls.some(c => c[0] === '/api/v1/k8s/clusters/c1/deploy-options?namespace=team-b')).toBe(true))
    cleanup()
    stub()
    open({ namespace: 'gone', namespaces: ['team-a', 'team-b'] })
    await screen.findByTestId('deploy-form')
    expect(screen.getByRole('combobox', { name: 'Namespace' }).textContent).toBe('team-a')
  })

  it('still opens when the lists cannot be read: names are typed, and the reason is said', async () => {
    stub({ options: (url: string) => (url.includes('namespace=') ? { status: 403, body: { error: 'out_of_project' } } : { status: 502, body: { error: 'unreachable' } }) })
    open()
    await screen.findByTestId('deploy-form')
    expect(screen.getByText('This namespace is not one of your projects.')).toBeTruthy()
    openTab('Environment')
    fireEvent.click(button('Add a variable'))
    await pick('Variable 1: source', 'Secret key')
    // No list to pick from: the Secret and its key are typed.
    type('Variable 1: Secret', 'db')
    type('Variable 1: key', 'password')
    expect((screen.getByRole('textbox', { name: 'Variable 1: Secret' }) as HTMLInputElement).value).toBe('db')
    cleanup()
    stub({ options: { status: 502, body: { error: 'unreachable' } } })
    open()
    await screen.findByTestId('deploy-form')
    expect(screen.getByText(/could not be read: names can still be typed/)).toBeTruthy()
  })
})

const LIVE = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'api', namespace: 'shop', resourceVersion: '4242', labels: { app: 'api' } },
  spec: {
    replicas: 2, revisionHistoryLimit: 10, selector: { matchLabels: { app: 'api' } },
    template: {
      metadata: { labels: { app: 'api' } },
      spec: {
        serviceAccountName: 'api', terminationGracePeriodSeconds: 45,
        containers: [{
          name: 'api', image: 'ghcr.io/acme/api:1.4.2', imagePullPolicy: 'IfNotPresent', args: ['--port=8080'],
          ports: [{ name: 'http', containerPort: 8080, protocol: 'TCP' }],
          env: [{ name: 'LOG_LEVEL', value: 'info' }],
          resources: { requests: { cpu: '100m', memory: '128Mi' } },
          readinessProbe: { httpGet: { path: '/ready', port: 'http', scheme: 'HTTPS' }, timeoutSeconds: 2 },
        }],
      },
    },
  },
}
const yamlOf = (o: unknown) => stringify(o, { lineWidth: 0 })
const editOf = (object: unknown): Stub => ({ manifest: { status: 200, body: { yaml: yamlOf(object) } } })
const TARGET = { namespace: 'shop', name: 'api' }

describe('DeployAppDialog: an existing Deployment', () => {
  it('reads it into the form, changes what was changed and nothing else, and names the object edited', async () => {
    const updated = { apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'api', action: 'update', before: 'image: a\n', after: 'image: b\n' }
    const f = stub({ ...editOf(LIVE), posts: [{ status: 200, body: { results: [updated] } }, { status: 200, body: { results: [{ ...updated, before: undefined, after: undefined }] } }] })
    const { onApplied } = open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    expect(f.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining([
      '/api/v1/k8s/clusters/c1/manifest?kind=deployment&namespace=shop&name=api',
      '/api/v1/k8s/clusters/c1/deploy-options?namespace=shop',
    ]))
    expect(screen.getByRole('heading', { name: 'Edit api' })).toBeTruthy()
    const name = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
    expect([name.value, name.disabled]).toEqual(['api', true])
    expect(screen.getByRole('combobox', { name: 'Namespace' }).getAttribute('aria-disabled')).toBe('true')
    // Nothing changed yet: nothing to check.
    expect(button('Check').disabled).toBe(true)
    type('Image', 'ghcr.io/acme/api:1.5.0')
    fireEvent.click(button('Check'))
    await screen.findByTestId('apply-result')
    const [dry] = posted(f)
    expect(dry).toMatchObject({ mode: 'edit', dryRun: true, source: 'form', expect: { kind: 'Deployment', namespace: 'shop', name: 'api' } })
    const expected = JSON.parse(JSON.stringify(LIVE))
    expected.spec.template.spec.containers[0].image = 'ghcr.io/acme/api:1.5.0'
    expect(parse(dry.yaml)).toEqual(expected)
    fireEvent.click(button('Apply'))
    await waitFor(() => expect(onApplied).toHaveBeenCalled())
    expect(posted(f)[1]).toMatchObject({ mode: 'edit', dryRun: false, yaml: dry.yaml })
  })

  it('an object changed meanwhile is refused (conflict), and nothing is applied', async () => {
    stub({ ...editOf(LIVE), posts: [{ status: 200, body: { results: [{ apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'api', action: 'failed', error: 'conflict' }] } }] })
    const { onApplied } = open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '5' } })
    fireEvent.click(button('Check'))
    expect(await screen.findByText(/The object changed since it was opened/)).toBeTruthy()
    expect(button('Apply').disabled).toBe(true)
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('does not offer what an edit does not write: no Service, no Ingress, no volume, no new Secret', async () => {
    stub(editOf(LIVE))
    open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    openTab('Network')
    expect((screen.getByRole('textbox', { name: 'Port 1: number' }) as HTMLInputElement).value).toBe('8080')
    expect(screen.queryByRole('checkbox', { name: 'Create a Service in front of these ports' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Port 1: Service port' })).toBeNull()
    expect(screen.getByText(/The Service and the Ingress of an existing application are not changed here/)).toBeTruthy()
    openTab('Environment')
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Variable 1: source' }))
    expect((await screen.findAllByRole('option')).map(o => o.textContent)).toEqual(['Value', 'ConfigMap key', 'Secret key'])
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    openTab('Storage')
    expect(screen.queryByRole('checkbox', { name: 'Add a persistent volume' })).toBeNull()
    expect(screen.getByText('No persistent volume.')).toBeTruthy()
    expect(screen.getByText('The volumes of an existing application are not changed here.')).toBeTruthy()
  })

  it.each([
    ['helm', { labels: { 'app.kubernetes.io/managed-by': 'Helm' } }, /managed by a Helm release/],
    ['flux', { labels: { 'kustomize.toolkit.fluxcd.io/name': 'apps' } }, /managed by Flux/],
    ['argocd', { labels: { 'argocd.argoproj.io/instance': 'api' } }, /managed by Argo CD/],
  ])('warns that %s puts back what is changed here, and still lets it be changed', async (_who, metadata, text) => {
    stub(editOf({ ...LIVE, metadata: { ...LIVE.metadata, ...metadata } }))
    open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    expect(screen.getByTestId('deploy-managed').textContent).toMatch(text)
    type('Image', 'ghcr.io/acme/api:2.0.0')
    expect(button('Check').disabled).toBe(false)
  })

  it('what the form cannot show is read only, with the way to the YAML; the rest stays editable', async () => {
    const complex = JSON.parse(JSON.stringify(LIVE))
    const c = complex.spec.template.spec.containers[0]
    c.ports[0].hostPort = 8080
    c.envFrom = [{ configMapRef: { name: 'all' } }]
    c.readinessProbe = { grpc: { port: 9000 } }
    complex.spec.template.spec.imagePullSecrets = [{ name: 'a' }, { name: 'b' }]
    complex.spec.template.spec.containers.push({ name: 'sidecar', image: 'envoy:1' })
    complex.spec.template.spec.volumes = [{ name: 'cache', emptyDir: {} }]
    const f = stub({ ...editOf(complex), posts: [{ status: 200, body: { results: [] } }] })
    const { onOpenYaml } = open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    const notes = () => screen.getAllByTestId('deploy-locked').map(n => n.textContent ?? '')
    expect(notes().join(' ')).toMatch(/several containers or init containers.*Several pull secrets/)
    for (const [tab, text] of [['Network', /These ports cannot be shown here/], ['Environment', /Some variables cannot be shown here/], ['Storage', /The volumes of this Deployment are not the single claim/], ['Health', /A probe cannot be shown here/]] as const) {
      openTab(tab)
      expect(notes().join(' ')).toMatch(text)
    }
    // The way to the YAML opens the Deployment as it was read.
    fireEvent.click(within(screen.getByTestId('deploy-locked')).getByRole('button', { name: 'Edit the YAML' }))
    expect(onOpenYaml).toHaveBeenCalledWith(yamlOf(complex), yamlOf(complex))
    // The image still changes, and what is locked goes back exactly as read.
    openTab('General')
    type('Image', 'ghcr.io/acme/api:2.0.0')
    fireEvent.click(button('Check'))
    await waitFor(() => expect(posted(f)).toHaveLength(1))
    const expected = JSON.parse(JSON.stringify(complex))
    expected.spec.template.spec.containers[0].image = 'ghcr.io/acme/api:2.0.0'
    expect(parse(posted(f)[0].yaml)).toEqual(expected)
  })

  it('shows the claim the form wrote, and hands the changed YAML over with the one it read', async () => {
    const withClaim = JSON.parse(JSON.stringify(LIVE))
    withClaim.spec.template.spec.volumes = [{ name: 'data', persistentVolumeClaim: { claimName: 'api-data' } }]
    withClaim.spec.template.spec.containers[0].volumeMounts = [{ name: 'data', mountPath: '/data' }]
    stub(editOf(withClaim))
    const { onOpenYaml } = open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    openTab('Storage')
    expect(screen.getByTestId('deploy-claim').textContent).toBe('Volume claim api-data, mounted on /data.')
    openTab('General')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '1' } })
    fireEvent.click(button('View the YAML'))
    const [changed, loaded] = onOpenYaml.mock.calls[0]
    expect(parse(changed).spec.replicas).toBe(1)
    expect(loaded).toBe(yamlOf(withClaim))
  })

  it('counts against the quota only what the edit adds', async () => {
    const f = stub({ ...editOf(LIVE), options: { status: 200, body: { ...OPTIONS, namespace: { ...OPTIONS.namespace!, quotas: QUOTA } } }, posts: [{ status: 200, body: { results: [] } }] })
    open({ edit: TARGET })
    await screen.findByTestId('deploy-form')
    // 0.2 CPU left, the Deployment already holds 2 x 100m: 4 replicas fit, 5 do not.
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '5' } })
    fireEvent.click(button('Check'))
    expect(screen.getByTestId('deploy-quota-shortfall')).toBeTruthy()
    expect(posted(f)).toEqual([])
    openTab('General')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Replicas' }), { target: { value: '4' } })
    fireEvent.click(button('Check'))
    await waitFor(() => expect(posted(f)).toHaveLength(1))
  })

  it('a Deployment that cannot be read leaves nothing to edit', async () => {
    stub({ manifest: { status: 403, body: { error: 'out_of_project' } } })
    open({ edit: TARGET })
    expect(await screen.findByText(/every object must belong to a namespace of your projects/)).toBeTruthy()
    expect(screen.queryByTestId('deploy-form')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Check' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'View the YAML' })).toBeNull()
    expect(button('Cancel')).toBeTruthy()
  })
})
