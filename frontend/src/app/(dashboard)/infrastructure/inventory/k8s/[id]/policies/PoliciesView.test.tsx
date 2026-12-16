import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { defaultSettings } from '@/lib/k8s/policies/catalog'
import { PoliciesView } from './PoliciesView'
import { filterViolations, modeOf, registryEntry, saveErrorKey, readErrorKey, withMode } from './policiesUi'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const v = (o: Record<string, unknown> = {}) => ({ policy: 'pxc-disallow-latest', rule: 'disallow-latest', result: 'fail', message: 'image nginx has no tag', namespace: 'team-a', kind: 'Deployment', name: 'web', apiVersion: 'apps/v1', ...o })
const violations = [
  v(), v({ kind: 'Pod', name: 'web-1' }),
  v({ policy: 'theirs', rule: null, namespace: 'team-b', name: 'db', message: 'theirs says no', result: 'warn' }),
]
function info(o: Record<string, unknown> = {}) {
  const settings = defaultSettings()
  settings.rules['disallow-latest'] = { enabled: true, mode: 'Audit', params: {}, excluded: [] }
  return {
    presence: 'proxcenter', brick: { status: 'installed', version: '3.10.0', replicas: 1, mirror: null }, settings,
    exposure: { nodePort: false, loadBalancer: true },
    policies: { ours: { 'disallow-latest': { name: 'pxc-disallow-latest', ready: true, actions: ['Audit'] } }, external: [{ name: 'team-policy', ready: true, actions: ['Deny'] }], truncated: false },
    counts: { 'disallow-latest': 2 }, violationCount: 3, reportsError: null, canManage: true, ...o,
  }
}

function stub(body = info(), put: (b: any) => { status: number; body: unknown } = () => ({ status: 200, body: { applied: [], removed: [] } })) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const r = put(JSON.parse(String(init.body)))
      return { ok: r.status < 400, status: r.status, json: async () => r.body }
    }
    if (url.endsWith('/violations')) return { ok: true, status: 200, json: async () => ({ violations, truncated: false, readAt: 'now', scope: 'cluster' }) }
    if (url.includes('/registries')) return { ok: true, status: 200, json: async () => ({ registries: [{ registryHost: 'harbor.lab', namespace: 'team' }] }) }
    return { ok: true, status: 200, json: async () => body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const puts = (f: ReturnType<typeof stub>) => f.mock.calls.filter(c => c[1]?.method === 'PUT').map(c => JSON.parse(String(c[1]!.body)))

describe('PoliciesView, rules', () => {
  it('lists the eight rules with their mode, the resources in violation and their state, then the external policies', async () => {
    stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    expect(await screen.findByText('No latest tag')).toBeTruthy()
    expect(screen.getAllByTestId(/^rule-/)).toHaveLength(8)
    const row = screen.getByTestId('rule-disallow-latest')
    expect(within(row).getByText('Ready')).toBeTruthy()
    expect(within(row).getByRole('button', { name: 'Show the 2 resources in violation' })).toBeTruthy()
    expect(screen.getByText('team-policy')).toBeTruthy()
    expect(screen.getByText('External')).toBeTruthy()
    expect(screen.getByText('Kyverno, chart 3.10.0')).toBeTruthy()
  })

  it('confirms Enforce with the count of resources that break the rule today, then writes it', async () => {
    const f = stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Mode No latest tag' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Enforce' }))
    expect(await screen.findByText('Enforce « No latest tag »?')).toBeTruthy()
    expect(screen.getByText(/2 resources break it today/)).toBeTruthy()
    expect(puts(f)).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Enforce' }))
    await waitFor(() => expect(puts(f)).toHaveLength(1))
    expect(puts(f)[0].rules['disallow-latest']).toMatchObject({ enabled: true, mode: 'Enforce' })
  })

  it('opens the parameters of a rule that needs a list before turning it on, the organization\'s registries filled in', async () => {
    const f = stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={['team-a']} />)
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Mode Allowed registries' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Audit' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('harbor.lab/team')).toBeTruthy()
    expect(puts(f)).toHaveLength(0)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(puts(f)).toHaveLength(1))
    expect(puts(f)[0].rules['allowed-registries'].params.registries).toEqual(['harbor.lab/team'])
  })

  it('says why the cluster refused the rules', async () => {
    stub(info(), () => ({ status: 409, body: { error: 'identity_unknown', rule: 'service-exposure' } }))
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Mode Service exposure of projects' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Audit' }))
    expect(await screen.findByText(/could not tell its own identity/)).toBeTruthy()
  })

  it('offers to refuse what Kyverno cannot judge only with 3 replicas', async () => {
    stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'When Kyverno does not answer' }))
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByRole('radio', { name: /Refused/ }) as HTMLInputElement).disabled).toBe(true)
    expect(within(dialog).getByText(/Refusing takes 3 admission replicas/)).toBeTruthy()
  })

  it('shows the rules read only to a reader, and of a Kyverno installed elsewhere', async () => {
    stub(info({ canManage: false, presence: 'foreign' }))
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    expect(await screen.findByText(/installed outside ProxCenter: its reports are shown/)).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: /^Mode / })).toBeNull()
    expect(screen.queryByRole('button', { name: 'When Kyverno does not answer' })).toBeNull()
  })
})

describe('PoliciesView, rule settings', () => {
  const open = async (name: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `Settings ${name}` }))
    return screen.findByRole('dialog')
  }

  it('takes the required labels and the namespaces left out, entry by entry', async () => {
    const f = stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={['team-a']} />)
    const dialog = await open('Required labels')
    const labels = within(dialog).getByRole('combobox', { name: 'Required labels' })
    fireEvent.change(labels, { target: { value: 'team' } })
    fireEvent.keyDown(labels, { key: 'Enter' })
    fireEvent.change(labels, { target: { value: 'bad label' } })
    fireEvent.keyDown(labels, { key: 'Enter' })
    const excluded = within(dialog).getByRole('combobox', { name: 'Namespaces left out' })
    fireEvent.change(excluded, { target: { value: 'team-a' } })
    fireEvent.keyDown(excluded, { key: 'Enter' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(puts(f)).toHaveLength(1))
    expect(puts(f)[0].rules['required-labels']).toMatchObject({ params: { labels: ['team'] }, excluded: ['team-a'] })
  })

  it('asks a CPU limit when told, and the restricted level', async () => {
    const f = stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    let dialog = await open('Requests and limits')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'CPU limit too' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(puts(f)).toHaveLength(1))
    expect(puts(f)[0].rules['require-resources'].params).toEqual({ cpuLimit: true })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    dialog = await open('Pod Security, whole cluster')
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Level' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Restricted' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(puts(f)).toHaveLength(2))
    expect(puts(f)[1].rules['pod-security'].params).toEqual({ level: 'restricted' })
  })

  it('shows the exposure rule\'s values as set in Projects, and keeps a refused save open with its reason', async () => {
    stub(info(), () => ({ status: 502, body: { error: 'cluster' } }))
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    const dialog = await open('Service exposure of projects')
    expect(within(dialog).getByText('Refused to members')).toBeTruthy()
    expect(within(dialog).getByText('Allowed to members')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText(/refused the policies or could not be reached/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('turns a rule off, and names a policy Kyverno would not take', async () => {
    const body = info({ policies: { ours: { 'disallow-latest': { name: 'pxc-disallow-latest', ready: false, message: 'compile error', actions: ['Audit'] } }, external: [], truncated: false } })
    const f = stub(body)
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    expect(await within(await screen.findByTestId('rule-disallow-latest')).findByText('Error')).toBeTruthy()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Mode No latest tag' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }))
    await waitFor(() => expect(puts(f)).toHaveLength(1))
    expect(puts(f)[0].rules['disallow-latest'].enabled).toBe(false)
  })

  it('says what Enforce would refuse is not known yet for a rule that is off', async () => {
    stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Mode Pod Security, whole cluster' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Enforce' }))
    expect(await screen.findByText(/Not known yet: the rule is off/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  })

  it('refuses what Kyverno cannot judge with 3 replicas', async () => {
    const f = stub(info({ brick: { status: 'installed', version: '3.10.0', replicas: 3, mirror: null } }))
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'When Kyverno does not answer' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('radio', { name: /Refused/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(puts(f)).toHaveLength(1))
    expect(puts(f)[0].failClosed).toBe(true)
  })
})

describe('PoliciesView, violations', () => {
  it('groups by policy, a group filtering the list, and opens a resource in its drawer then in the explorer', async () => {
    stub()
    const open = vi.fn()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} onOpenResource={open} />)
    fireEvent.click(await screen.findByRole('tab', { name: /Violations/ }))
    const groups = await screen.findByTestId('violation-groups')
    expect(within(groups).getByText('No latest tag · 2')).toBeTruthy()
    expect(within(groups).getByText('theirs · 1')).toBeTruthy()
    fireEvent.click(within(groups).getByText('theirs · 1'))
    expect(screen.queryByText('web-1')).toBeNull()
    fireEvent.click(screen.getByText('db'))
    expect(await screen.findByText('theirs says no', { selector: 'td' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open the resource' }))
    expect(open).toHaveBeenCalledWith('deployment', expect.objectContaining({ kind: 'deployment', name: 'db', namespace: 'team-b' }))
  })

  it('groups by namespace, and keeps to the namespace the explorer is on', async () => {
    stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="team-a" clusterWide namespaces={[]} />)
    fireEvent.click(await screen.findByRole('tab', { name: /Violations/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'By namespace' }))
    const groups = screen.getByTestId('violation-groups')
    expect(within(groups).getByText('team-a · 2')).toBeTruthy()
    expect(within(groups).queryByText(/team-b/)).toBeNull()
  })

  it('jumps from a rule\'s count to its violations', async () => {
    stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show the 2 resources in violation' }))
    expect(await screen.findByText('web-1')).toBeTruthy()
    expect(screen.queryByText('db')).toBeNull()
  })

  it('shows a project member its violations and its network, never the rules', async () => {
    const f = stub()
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide={false} namespaces={[]} />)
    expect(await screen.findByText('web')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'Rules' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Network' })).toBeTruthy()
    // The network is read when its tab opens only.
    expect(f.mock.calls.map(c => String(c[0]))).toEqual(['/api/v1/k8s/clusters/c1/policies/violations'])
  })

  it('says when the reports cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ error: 'unreachable' }) })))
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide={false} namespaces={[]} />)
    expect(await screen.findByText('The cluster could not be reached.')).toBeTruthy()
  })
})

describe('policiesUi', () => {
  it('turns a mode into settings, a rule keeping its mode while off', () => {
    const s = defaultSettings()
    const enforced = withMode(s, 'disallow-latest', 'Enforce')
    expect(modeOf(enforced.rules['disallow-latest'])).toBe('Enforce')
    const off = withMode(enforced, 'disallow-latest', 'off')
    expect(off.rules['disallow-latest']).toMatchObject({ enabled: false, mode: 'Enforce' })
    expect(modeOf(off.rules['disallow-latest'])).toBe('off')
  })

  it('maps codes, registries and filters', () => {
    expect(saveErrorKey('cluster')).toBe('cluster')
    expect(saveErrorKey('weird')).toBe('generic')
    expect(readErrorKey(undefined)).toBe('unreachable')
    expect(registryEntry({ registryHost: 'Harbor.Lab', namespace: null })).toBe('harbor.lab')
    expect(registryEntry({ registryHost: '' })).toBeNull()
    expect(filterViolations(violations as any, { by: 'namespace', key: 'team-b' }, '', '').map(x => x.name)).toEqual(['db'])
    expect(filterViolations(violations as any, null, '', 'WEB-1').map(x => x.name)).toEqual(['web-1'])
  })
})
