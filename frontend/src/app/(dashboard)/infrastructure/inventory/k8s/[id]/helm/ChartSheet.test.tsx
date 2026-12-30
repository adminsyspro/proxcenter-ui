import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { ChartSheet } from './ChartSheet'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

type Answer = { status?: number; body: unknown }
type Route = Answer | ((init: RequestInit | undefined, url: string) => Answer)
function stub(routes: Record<string, Route>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const hit = Object.entries(routes).filter(([k]) => key.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]
    const raw = hit?.[1] ?? { status: 404, body: { error: 'not_found' } }
    const a = typeof raw === 'function' ? raw(init, url) : raw
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const BASE = '/api/v1/k8s/clusters/c1'
const PACKAGE = `GET ${BASE}/helm/catalog/package`
const INSPECT = `POST ${BASE}/helm/chart/inspect`
const INFRA = `GET ${BASE}/infra`
const NAMESPACES = `GET ${BASE}/resources?kind=namespace`
const SOURCE = { type: 'artifacthub' as const, repo: 'grafana', chart: 'grafana' }

const detail = (over: Record<string, unknown> = {}) => ({
  id: 'p1', name: 'grafana', description: 'Dashboards', version: '8.5.0', appVersion: '11.2.0', logoImageId: '', stars: 10,
  official: true, signed: false, deprecated: false, hasSchema: false,
  repo: { name: 'grafana', displayName: 'Grafana', organization: 'grafana', official: true, verifiedPublisher: true },
  readme: '# Grafana\n\nThe [docs](https://grafana.com/docs).\n\n<script>window.pwned = 1</script>\n',
  kubeVersion: '>=1.25.0-0',
  versions: [
    { version: '9.0.0-rc.1', ts: 3, prerelease: true },
    { version: '8.5.0', appVersion: '11.2.0', ts: 2, prerelease: false },
    { version: '8.4.0', appVersion: '11.1.0', ts: 1, prerelease: false },
  ],
  images: ['docker.io/grafana/grafana:11.2.0', 'docker.io/library/busybox:1.31.1'],
  ...over,
})
const VALUES: Record<string, string> = {
  '8.5.0': '# Grafana values\nreplicas: 1\nadminPassword: ""\nservice:\n  type: ClusterIP\n',
  '8.4.0': '# Grafana values\nreplicas: 1\nadminPassword: ""\nservice:\n  type: NodePort\n',
}
const inspect = (init: RequestInit | undefined): Answer => {
  const { version } = JSON.parse(String(init?.body))
  if (!VALUES[version]) return { status: 502, body: { error: 'catalog_unreachable' } }
  return { body: { name: 'grafana', version, appVersion: '11', kubeVersion: '', dependencies: [], values: VALUES[version], schema: '', digest: `sha256:${version}` } }
}
const infra = (over: Record<string, unknown> = {}) => ({
  body: { detection: { csi: 'proxcenter', metallb: 'proxcenter', otherLb: null, serviceLb: false, defaultClass: 'proxmox-local-zfs', defaultProvisioner: 'csi.proxmox.sinextra.dev', csiVolumes: [], lbServices: 0, nodes: [], ...over } },
})
const baseRoutes = (over: Record<string, Route> = {}): Record<string, Route> => ({
  [PACKAGE]: { body: detail() },
  [INSPECT]: inspect,
  [INFRA]: infra(),
  [NAMESPACES]: { body: { items: [{ name: 'default' }, { name: 'monitoring' }] } },
  ...over,
})

type Props = React.ComponentProps<typeof ChartSheet>
function mount(props: Partial<Props> = {}) {
  const onDone = vi.fn()
  const onBack = vi.fn()
  const onClose = vi.fn()
  const onDeploying = vi.fn()
  renderWithProviders(<ChartSheet clusterId="c1" source={SOURCE} canManage gitops={[]} onBack={onBack} onDone={onDone} onClose={onClose} onDeploying={onDeploying} {...props} />)
  return { onDone, onBack, onClose, onDeploying }
}
const PROGRESS_BODY = { body: { pods: [{ name: 'graf-7d9-x', phase: 'Running', ready: 1, total: 1, reason: null }], volumes: [], events: [] } }
const calls = (m: ReturnType<typeof stub>, key: string) => m.mock.calls.filter(([u, init]) => `${init?.method ?? 'GET'} ${u}`.startsWith(key))
const field = () => screen.getByRole('textbox', { name: 'Values (YAML)' }) as HTMLTextAreaElement
const installButton = () => screen.getByRole('button', { name: 'Install' }) as HTMLButtonElement
async function ready() {
  await screen.findByRole('tab', { name: 'Values' })
  fireEvent.click(screen.getByRole('tab', { name: 'Values' }))
  await waitFor(() => expect(field().value).toContain('Grafana values'))
}
async function pickVersion(label: string | RegExp) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Version' }))
  fireEvent.click(await screen.findByRole('option', { name: label }))
}

describe('ChartSheet', () => {
  it('inspects the chosen version, marks prereleases, and resets the editor on its defaults', async () => {
    const f = stub(baseRoutes())
    mount()
    await ready()
    expect(JSON.parse(String(calls(f, INSPECT)[0][1]!.body))).toEqual({ source: SOURCE, version: '8.5.0' })
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Version' }))
    expect(await screen.findByRole('option', { name: '9.0.0-rc.1 (prerelease)' })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: '8.4.0' }))
    await waitFor(() => expect(field().value).toContain('NodePort'))
    expect(JSON.parse(String(calls(f, INSPECT).at(-1)![1]!.body))).toEqual({ source: SOURCE, version: '8.4.0' })
    expect(calls(f, PACKAGE).map(c => String(c[0]))).toContain(`${BASE}/helm/catalog/package?repo=grafana&chart=grafana&version=8.4.0`)
  })

  it('asks before a version change throws away edited values', async () => {
    const f = stub(baseRoutes())
    mount()
    await ready()
    fireEvent.change(field(), { target: { value: 'replicas: 5\n' } })
    await pickVersion('8.4.0')
    const confirm = await screen.findByRole('dialog')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(field().value).toBe('replicas: 5\n')
    expect(calls(f, INSPECT)).toHaveLength(1)
    await pickVersion('8.4.0')
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Change version' }))
    await waitFor(() => expect(field().value).toContain('NodePort'))
  })

  it('disables Install on broken YAML or an invalid name', async () => {
    stub(baseRoutes())
    mount()
    await ready()
    await waitFor(() => expect(installButton().disabled).toBe(false))
    fireEvent.change(field(), { target: { value: 'service: [\n' } })
    expect(installButton().disabled).toBe(true)
    fireEvent.change(field(), { target: { value: 'replicas: 2\n' } })
    expect(installButton().disabled).toBe(false)
    fireEvent.change(screen.getByRole('textbox', { name: 'Release name' }), { target: { value: 'Graf_ana' } })
    expect(installButton().disabled).toBe(true)
    expect(screen.getByText(/Lowercase letters, digits, dashes and dots/)).toBeTruthy()
  })

  it('a reader (k8s.view only) sees the chart and its values, without the install fields nor an Install button', async () => {
    const f = stub(baseRoutes())
    mount({ canManage: false })
    await ready()
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Release name' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Namespace' })).toBeNull()
    expect(field().readOnly).toBe(true)
    expect(field().value).toContain('Grafana values')
    expect(screen.getByRole('combobox', { name: 'Version' })).toBeTruthy()
    expect(calls(f, NAMESPACES)).toHaveLength(0)
  })

  it('keeps a project member\'s install to the namespaces it writes in, without reading the cluster\'s list', async () => {
    const f = stub(baseRoutes())
    mount({ writeNamespaces: ['team-a', 'team-b'] })
    await ready()
    const ns = screen.getByRole('combobox', { name: 'Namespace' }) as HTMLInputElement
    expect(ns.value).toBe('team-a')
    expect(screen.getByText("One of your projects' namespaces where you write.")).toBeTruthy()
    expect(installButton().disabled).toBe(false)
    fireEvent.change(ns, { target: { value: 'kube-system' } })
    expect(await screen.findByText('You cannot install in this namespace: pick one of your projects where you write.')).toBeTruthy()
    expect(installButton().disabled).toBe(true)
    fireEvent.change(ns, { target: { value: 'team-b' } })
    await waitFor(() => expect(installButton().disabled).toBe(false))
    expect(calls(f, NAMESPACES)).toHaveLength(0)
  })

  it('posts the digest, version, namespace, release and values, then the deployment status replaces the sheet', async () => {
    const f = stub(baseRoutes({
      [`POST ${BASE}/helm/releases`]: { status: 202, body: { id: 'op1', status: 'queued' } },
      [`GET ${BASE}/helm/operations/op1`]: { body: { id: 'op1', status: 'succeeded', startedAt: '2026-12-06T14:02:11Z', finishedAt: '2026-12-06T14:03:00Z' } },
      [`GET ${BASE}/helm/releases/monitoring/graf/progress`]: PROGRESS_BODY,
    }))
    const { onDone, onDeploying } = mount()
    await ready()
    expect((screen.getByRole('textbox', { name: 'Release name' }) as HTMLInputElement).value).toBe('grafana')
    expect((screen.getByRole('combobox', { name: 'Namespace' }) as HTMLInputElement).value).toBe('default')
    fireEvent.change(screen.getByRole('textbox', { name: 'Release name' }), { target: { value: 'graf' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'monitoring' } })
    fireEvent.change(field(), { target: { value: VALUES['8.5.0'].replace('replicas: 1', 'replicas: 2') } })
    fireEvent.click(installButton())
    const open = await screen.findByRole('button', { name: 'Open the release' })
    expect(onDeploying).toHaveBeenLastCalledWith('Installing grafana')
    expect(screen.queryByRole('tab', { name: 'Values' })).toBeNull()
    expect(screen.getByTestId('deploy-target').textContent).toBe('monitoring/graf')
    expect(await screen.findByText('graf-7d9-x')).toBeTruthy()
    expect(onDone).not.toHaveBeenCalled()
    fireEvent.click(open)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledWith({ namespace: 'monitoring', release: 'graf' })
    expect(JSON.parse(String(calls(f, `POST ${BASE}/helm/releases`)[0][1]!.body))).toEqual({
      source: SOURCE, version: '8.5.0', digest: 'sha256:8.5.0', namespace: 'monitoring', release: 'graf',
      values: VALUES['8.5.0'].replace('replicas: 1', 'replicas: 2'),
    })
  })

  it('never hands the release over by itself; Close leaves the operation to run', async () => {
    stub(baseRoutes({
      [`POST ${BASE}/helm/releases`]: { status: 202, body: { id: 'op1', status: 'queued' } },
      [`GET ${BASE}/helm/operations/op1`]: { body: { id: 'op1', status: 'succeeded' } },
    }))
    const { onDone, onClose } = mount()
    await ready()
    await waitFor(() => expect(installButton().disabled).toBe(false))
    vi.useFakeTimers()
    fireEvent.click(installButton())
    for (let i = 0; i < 50 && !screen.queryByRole('button', { name: 'Open the release' }); i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    }
    expect(screen.getByRole('button', { name: 'Open the release' })).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(onDone).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('tells the host the deployment ended when the sheet goes', async () => {
    stub(baseRoutes({
      [`POST ${BASE}/helm/releases`]: { status: 202, body: { id: 'op1', status: 'queued' } },
      [`GET ${BASE}/helm/operations/op1`]: { body: { id: 'op1', status: 'running' } },
    }))
    const { onDeploying } = mount()
    await ready()
    await waitFor(() => expect(installButton().disabled).toBe(false))
    fireEvent.click(installButton())
    await screen.findAllByText('Deploying')
    expect(onDeploying).toHaveBeenLastCalledWith('Installing grafana')
    cleanup()
    expect(onDeploying).toHaveBeenLastCalledWith(null)
  })

  it('upgrades: posts to the release\'s upgrade route, the user\'s values carried, name and namespace frozen', async () => {
    const f = stub(baseRoutes({
      [`POST ${BASE}/helm/releases/monitoring/graf/upgrade`]: { status: 202, body: { id: 'op2', status: 'queued' } },
      [`GET ${BASE}/helm/operations/op2`]: { body: { id: 'op2', status: 'running' } },
    }))
    const { onDeploying } = mount({ upgrade: { namespace: 'monitoring', release: 'graf', currentVersion: '8.4.0', overridesYaml: 'replicas: 3\nadminPassword: "[redacted:0123abcd]"\n' } })
    await waitFor(() => expect(field().value).toContain('replicas: 3'))
    expect(field().value).toContain('[redacted:0123abcd]')
    expect((screen.getByRole('textbox', { name: 'Release name' }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('combobox', { name: 'Namespace' }) as HTMLInputElement).disabled).toBe(true)
    const button = screen.getByRole('button', { name: 'Upgrade' }) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    expect((await screen.findAllByText('Deploying')).length).toBeGreaterThan(0)
    expect(screen.getByText('Deploying', { selector: '[role="status"][aria-live="polite"]' })).toBeTruthy()
    expect(screen.getByTestId('deploy-target').textContent).toBe('monitoring/graf')
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    const body = JSON.parse(String(calls(f, `POST ${BASE}/helm/releases/monitoring/graf/upgrade`)[0][1]!.body))
    expect(body).toMatchObject({ source: SOURCE, version: '8.5.0', digest: 'sha256:8.5.0', namespace: 'monitoring', release: 'graf' })
    expect(body.values).toContain('replicas: 3')
    expect(calls(f, `POST ${BASE}/helm/releases`).filter(c => String(c[0]) === `${BASE}/helm/releases`)).toHaveLength(0)
    expect(onDeploying).toHaveBeenLastCalledWith('Upgrading graf')
  })

  it('says, on upgrade, that a version change restarts from the release\'s values', async () => {
    stub(baseRoutes())
    mount({ upgrade: { namespace: 'monitoring', release: 'graf', currentVersion: '8.4.0', overridesYaml: 'replicas: 3\n' } })
    await waitFor(() => expect(field().value).toContain('replicas: 3'))
    fireEvent.change(field(), { target: { value: 'replicas: 5\n' } })
    fireEvent.click(screen.getByRole('button', { name: 'Differences' }))
    expect(screen.getByText('Release values')).toBeTruthy()
    await pickVersion('8.4.0')
    expect(within(await screen.findByRole('dialog')).getByText(/release's values carried onto version 8\.4\.0/)).toBeTruthy()
  })

  it('shows, on upgrade, what the chosen version changes against the running one', async () => {
    stub(baseRoutes())
    mount({ upgrade: { namespace: 'monitoring', release: 'graf', currentVersion: '8.4.0', overridesYaml: '' } })
    fireEvent.click(await screen.findByRole('button', { name: 'What this version changes' }))
    expect(await screen.findByText('1 line differs.')).toBeTruthy()
    expect(screen.getAllByText('type: NodePort').length).toBeGreaterThan(0)
    expect(screen.getAllByText('type: ClusterIP').length).toBeGreaterThan(0)
  })

  it('keeps the upgrade possible when the running version cannot be read', async () => {
    stub(baseRoutes())
    mount({ upgrade: { namespace: 'monitoring', release: 'graf', currentVersion: '7.0.0', overridesYaml: '' } })
    fireEvent.click(await screen.findByRole('button', { name: 'What this version changes' }))
    expect(await screen.findByText('Comparison unavailable')).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Upgrade' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('says what Proxmox gives the chart: CSI default storage and MetalLB', async () => {
    stub(baseRoutes())
    mount({ onOpenInfra: vi.fn() })
    expect(await screen.findByText('Default storage proxmox-local-zfs (Proxmox CSI)')).toBeTruthy()
    expect(screen.getByText('MetalLB addresses available')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open the infrastructure bricks' })).toBeNull()
  })

  it('names a default storage that is not Proxmox, and k3s\'s ServiceLB', async () => {
    stub(baseRoutes({ [INFRA]: infra({ csi: 'proxcenter', metallb: 'absent', serviceLb: true, otherLb: 'cilium', defaultClass: 'local-path', defaultProvisioner: 'rancher.io/local-path' }) }))
    const onOpenInfra = vi.fn()
    mount({ onOpenInfra })
    expect(await screen.findByText('Default storage local-path (not Proxmox)')).toBeTruthy()
    expect(screen.getByText('Addresses given by ServiceLB (k3s)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open the infrastructure bricks' }))
    expect(onOpenInfra).toHaveBeenCalled()
  })

  it('names another load balancer, and warns of no default class', async () => {
    stub(baseRoutes({ [INFRA]: infra({ csi: 'absent', metallb: 'absent', serviceLb: false, otherLb: 'kube-vip', defaultClass: null, defaultProvisioner: null }) }))
    mount()
    expect(await screen.findByText('No default StorageClass: the volumes will stay pending')).toBeTruthy()
    expect(screen.getByText('Addresses given by kube-vip')).toBeTruthy()
  })

  it('warns that a LoadBalancer gets no address with no balancer at all', async () => {
    stub(baseRoutes({ [INFRA]: infra({ csi: 'absent', metallb: 'absent', serviceLb: false, otherLb: null, defaultClass: null, defaultProvisioner: null }) }))
    const onOpenInfra = vi.fn()
    mount({ onOpenInfra })
    expect(await screen.findByText('MetalLB missing: a LoadBalancer service will get no address')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Open the infrastructure bricks' })).toHaveLength(2)
  })

  it('requires the Flux acknowledgement when Flux owns the release', async () => {
    stub(baseRoutes())
    mount({ fluxOwner: 'monitoring/grafana', gitops: ['flux'] })
    await ready()
    expect(screen.getByText(/This cluster is managed by Flux/)).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /Flux \(monitoring\/grafana\) may undo this change/ })).toBeTruthy())
    expect(installButton().disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /Flux \(monitoring\/grafana\) may undo this change/ }))
    expect(installButton().disabled).toBe(false)
  })

  it('translates a refusal of the start', async () => {
    stub(baseRoutes({ [`POST ${BASE}/helm/releases`]: { status: 409, body: { error: 'release_exists' } } }))
    mount()
    await ready()
    await waitFor(() => expect(installButton().disabled).toBe(false))
    fireEvent.click(installButton())
    expect(await screen.findByText('A release of this name already exists in this namespace.')).toBeTruthy()
    expect(installButton().disabled).toBe(false)
  })

  it('a cluster that could not be read before the install: the view\'s own message, never the cause', async () => {
    stub(baseRoutes({ [`POST ${BASE}/helm/releases`]: { status: 502, body: { error: 'cluster_unreachable', message: 'the cluster could not be read' } } }))
    mount()
    await ready()
    await waitFor(() => expect(installButton().disabled).toBe(false))
    fireEvent.click(installButton())
    expect(await screen.findByText('The cluster could not be reached.')).toBeTruthy()
    expect(screen.queryByText(/could not be read/)).toBeNull()
  })

  it('names the misplaced mask of an upgrade', async () => {
    stub(baseRoutes({ [`POST ${BASE}/helm/releases/monitoring/graf/upgrade`]: { status: 400, body: { error: 'mask_misplaced', path: 'auth.password' } } }))
    mount({ upgrade: { namespace: 'monitoring', release: 'graf', currentVersion: '8.4.0', overridesYaml: '' } })
    const button = await screen.findByRole('button', { name: 'Upgrade' }) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    expect(await screen.findByText('The masked value of auth.password was moved: enter it again.')).toBeTruthy()
  })

  it('shows Helm\'s message of a failure and the Pod Security hint; once its release is uninstalled, the sheet keeps what was typed', async () => {
    const f = stub(baseRoutes({
      [`POST ${BASE}/helm/releases`]: { status: 202, body: { id: 'op3', status: 'queued' } },
      [`GET ${BASE}/helm/operations/op3`]: { body: { id: 'op3', status: 'failed', error: 'pods "grafana-0" is forbidden: violates PodSecurity "restricted:latest"' } },
      [`GET ${BASE}/helm/releases/default/graf7`]: { body: { revisions: [{ revision: 1, status: 'failed' }] } },
      [`POST ${BASE}/helm/releases/default/graf7/uninstall`]: { status: 202, body: { id: 'op-u', status: 'queued' } },
      [`GET ${BASE}/helm/operations/op-u`]: { body: { id: 'op-u', status: 'succeeded' } },
    }))
    const { onDone, onDeploying } = mount()
    await ready()
    fireEvent.change(screen.getByRole('textbox', { name: 'Release name' }), { target: { value: 'graf7' } })
    fireEvent.change(field(), { target: { value: 'replicas: 7\n' } })
    await waitFor(() => expect(installButton().disabled).toBe(false))
    fireEvent.click(installButton())
    expect(await screen.findByText('Failed')).toBeTruthy()
    expect(screen.getByText(/violates PodSecurity "restricted:latest"/)).toBeTruthy()
    expect(screen.getByText('The namespace enforces a Pod Security policy that refuses this chart.')).toBeTruthy()
    expect(onDone).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Uninstall and back to the chart' }))
    expect(screen.getByText('The failed release default/graf7 will be uninstalled.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Values' }))
    expect(field().value).toBe('replicas: 7\n')
    expect(calls(f, `POST ${BASE}/helm/releases/default/graf7/uninstall`)).toHaveLength(1)
    const name = screen.getByRole('textbox', { name: 'Release name' }) as HTMLInputElement
    expect(name.value).toBe('graf7')
    expect(name.disabled).toBe(false)
    expect((screen.getByRole('combobox', { name: 'Namespace' }) as HTMLInputElement).disabled).toBe(false)
    expect(screen.queryByText('Failed')).toBeNull()
    expect(onDeploying).toHaveBeenLastCalledWith(null)
    await waitFor(() => expect(installButton().disabled).toBe(false))
    expect(calls(f, `POST ${BASE}/helm/releases`).filter(c => String(c[0]) === `${BASE}/helm/releases`)).toHaveLength(1)
  })

  it('says when the operation is no longer known', async () => {
    stub(baseRoutes({
      [`POST ${BASE}/helm/releases`]: { status: 202, body: { id: 'op4', status: 'queued' } },
      [`GET ${BASE}/helm/operations/op4`]: { status: 404, body: { error: 'not_found' } },
    }))
    mount()
    await ready()
    await waitFor(() => expect(installButton().disabled).toBe(false))
    fireEvent.click(installButton())
    expect(await screen.findByText('The state of the operation is no longer known. Look for the release in the list.')).toBeTruthy()
  })

  it('renders the README without raw HTML, links opening in a new tab', async () => {
    stub(baseRoutes())
    const { container } = renderWithProviders(<ChartSheet clusterId="c1" source={SOURCE} canManage gitops={[]} onBack={() => {}} onDone={() => {}} onClose={() => {}} />)
    const link = await screen.findByRole('link', { name: 'docs' })
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(container.querySelector('script')).toBeNull()
    expect(container.textContent).not.toContain('window.pwned')
  })

  it('shows a README image only from an absolute https URL, the others as their text', async () => {
    stub(baseRoutes({ [PACKAGE]: { body: detail({ readme: '![shot](https://img.example/a.png)\n\n![lan](http://10.0.0.1/x.png)\n\n![rel](docs/x.png)\n' }) } }))
    const { container } = renderWithProviders(<ChartSheet clusterId="c1" source={SOURCE} canManage gitops={[]} onBack={() => {}} onDone={() => {}} onClose={() => {}} />)
    await screen.findByText('lan')
    const imgs = [...container.querySelectorAll('img')].map(i => i.getAttribute('src'))
    expect(imgs).toEqual(['https://img.example/a.png'])
    expect(screen.getByText('rel')).toBeTruthy()
    expect(container.innerHTML).not.toContain('10.0.0.1')
    expect(container.innerHTML).not.toContain('docs/x.png')
  })

  it('lists the images of the chart', async () => {
    stub(baseRoutes())
    mount()
    fireEvent.click(await screen.findByRole('tab', { name: 'Images' }))
    expect(screen.getByText('docker.io/grafana/grafana:11.2.0')).toBeTruthy()
  })

  it('opens an empty editor with a hint for a chart without default values', async () => {
    stub(baseRoutes({ [INSPECT]: { body: { name: 'grafana', version: '8.5.0', appVersion: '', kubeVersion: '', dependencies: [], values: '', schema: '', digest: 'sha256:x' } } }))
    mount()
    fireEvent.click(await screen.findByRole('tab', { name: 'Values' }))
    expect(await screen.findByText('This chart offers no default values.')).toBeTruthy()
    expect(field().value).toBe('')
    await waitFor(() => expect(installButton().disabled).toBe(false))
  })

  it('shows a failed chart read and goes back', async () => {
    stub(baseRoutes({ [INSPECT]: { status: 413, body: { error: 'chart_too_large' } } }))
    const { onBack } = mount()
    expect(await screen.findByText('This chart is too large: archive over 20 MB, or values.yaml over 1 MB.')).toBeTruthy()
    expect(installButton().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Back to the list' }))
    expect(onBack).toHaveBeenCalled()
  })
})
