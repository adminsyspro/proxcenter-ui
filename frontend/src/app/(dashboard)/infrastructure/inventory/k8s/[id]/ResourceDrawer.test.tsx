import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import type { ResourceDetail, ResourceListItem } from '@/lib/k8s/types'
import { ResourceDrawer } from './ResourceDrawer'

const realClipboard = navigator.clipboard
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Object.assign(navigator, { clipboard: realClipboard })
})

const POD_DETAIL: ResourceDetail = {
  ref: { kind: 'pod', namespace: 'shop', name: 'web-7d4b9c-x2k', uid: 'u1' } as never,
  createdAt: '2026-12-01T08:00:00Z',
  labels: { app: 'web' },
  annotations: {},
  summary: { phase: 'Running', ready: '0/1', reason: 'CrashLoopBackOff' },
  owners: [{ kind: 'ReplicaSet', name: 'web-7d4b9c', uid: 'rs-uid' }, { kind: 'Deployment', name: 'web' }],
  containers: [{
    name: 'app', image: 'registry/team/web:1.2', ready: false, restartCount: 6618, state: 'waiting:CrashLoopBackOff',
    waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s restarting failed container' },
    lastExit: { reason: 'Error', exitCode: 1, finishedAt: '2026-12-01T09:00:00Z' },
    ports: ['8080/TCP'], requests: { cpu: '200m', memory: '512Mi' }, limits: { cpu: '1', memory: '2Gi' },
  }],
  sections: [
    { title: 'info', rows: [{ label: 'Node', value: 'k8s-lot1-w1' }, { label: 'Pod IP', value: '10.244.1.10' }, { label: 'QoS Class', value: 'Burstable' }] },
    { title: 'conditions', table: { columns: ['type', 'status', 'reason'], rows: [['Ready', 'False', 'ContainersNotReady']] } },
  ],
  yaml: 'kind: Pod',
}

const DEPLOY_DETAIL: ResourceDetail = {
  ...POD_DETAIL,
  ref: { kind: 'deployment', namespace: 'shop', name: 'web', uid: 'u2' } as never,
  summary: {},
  owners: [],
  containers: undefined,
  sections: [],
  pods: [
    { name: 'web-1', namespace: 'shop', uid: 'p1', phase: 'Running', ready: '1/1', restarts: 0 },
    { name: 'web-2', namespace: 'shop', uid: 'p2', phase: 'Running', ready: '0/1', restarts: 9, reason: 'CrashLoopBackOff' },
  ],
}

function stub(detail: ResourceDetail) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes('/events')) return { ok: true, status: 200, json: async () => ({ items: [] }) }
    return { ok: true, status: 200, json: async () => ({ detail }) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const item = (kind: string, name: string, uid = 'u'): ResourceListItem => ({ kind, name, namespace: kind === 'node' ? undefined : 'shop', uid, createdAt: '', summary: {} })

function render(kind: 'pod' | 'deployment' | 'node', canManage = true, uid = 'u') {
  const onWorkloadAction = vi.fn()
  const onOpenRelated = vi.fn()
  const onPodAccess = vi.fn()
  const names = { pod: 'web-7d4b9c-x2k', deployment: 'web', node: 'k8s-lot1-cp' }
  renderWithProviders(
    <ResourceDrawer
      clusterId="c1"
      kind={kindByApiKind(kind)!}
      item={item(kind, names[kind], uid)}
      canManage={canManage}
      onClose={vi.fn()}
      onWorkloadAction={onWorkloadAction}
      onOpenRelated={onOpenRelated}
      onPodAccess={onPodAccess}
    />,
  )
  return { onWorkloadAction, onOpenRelated, onPodAccess }
}

describe('ResourceDrawer', () => {
  it('offers a Metrics tab on pods and workloads, not on nodes', async () => {
    const f = stub(DEPLOY_DETAIL)
    render('deployment')
    fireEvent.click(await screen.findByRole('tab', { name: 'Metrics' }))
    await waitFor(() => expect(f.mock.calls.some(c => String(c[0]).includes('/metrics/series?kind=deployment&namespace=shop&name=web&period=1h'))).toBe(true))
    cleanup()
    stub(POD_DETAIL)
    render('node')
    await screen.findByRole('tab', { name: 'Events' })
    expect(screen.queryByRole('tab', { name: 'Metrics' })).toBeNull()
  })

  it('leaves the page behind in its own colours, the panel set off by a line', async () => {
    stub(POD_DETAIL)
    render('pod')
    await screen.findAllByText('CrashLoopBackOff')
    expect(document.querySelector('.MuiBackdrop-root')?.classList.contains('MuiBackdrop-invisible')).toBe(true)
    const paper = document.querySelector<HTMLElement>('.MuiDrawer-paper')!
    expect(getComputedStyle(paper).borderLeftStyle).toBe('solid')
  })

  it('names what keeps the pod from running, in the header and the issues box', async () => {
    stub(POD_DETAIL)
    render('pod')
    expect(await screen.findAllByText('CrashLoopBackOff')).not.toHaveLength(0)
    expect(screen.getByText(/app: CrashLoopBackOff \(back-off 5m0s restarting failed container\)/)).toBeTruthy()
  })

  it('shows each container in full: wait, last exit, ports, requests and limits', async () => {
    stub(POD_DETAIL)
    render('pod')
    const card = await screen.findByRole('group', { name: 'app' })
    expect(within(card).getByText(/^Error \(code 1\)/)).toBeTruthy()
    expect(within(card).getByText('8080/TCP')).toBeTruthy()
    expect(within(card).getByText('CPU 200m · memory 512Mi')).toBeTruthy()
    expect(within(card).getByText('CPU 1 · memory 2Gi')).toBeTruthy()
    expect(within(card).getByRole('button', { name: 'Copy registry/team/web:1.2' })).toBeTruthy()
  })

  it('lets the node and the IPs be copied', async () => {
    stub(POD_DETAIL)
    const write = vi.fn()
    Object.assign(navigator, { clipboard: { writeText: write } })
    render('pod')
    fireEvent.click(await screen.findByRole('button', { name: 'Copy k8s-lot1-w1' }))
    expect(write).toHaveBeenCalledWith('k8s-lot1-w1')
    expect(screen.getByRole('button', { name: 'Copy 10.244.1.10' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Copy Burstable' })).toBeNull()
  })

  it('spreads its buttons over the whole width of the panel', async () => {
    stub(POD_DETAIL)
    render('pod')
    const del = await screen.findByRole('button', { name: 'Delete' })
    const row = del.parentElement!
    expect(row.hasAttribute('data-actions')).toBe(true)
    const buttons = row.querySelectorAll<HTMLElement>(':scope > .MuiButton-root')
    expect(buttons.length).toBeGreaterThan(1)
    for (const button of buttons) {
      expect(getComputedStyle(button).flexGrow).toBe('1')
    }
  })

  it('offers the actions of the kind to a manager, and the logs of a pod', async () => {
    stub(POD_DETAIL)
    const { onWorkloadAction } = render('pod')
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    expect(onWorkloadAction).toHaveBeenCalledWith('delete', expect.objectContaining({ name: 'web-7d4b9c-x2k' }))
    fireEvent.click(screen.getByRole('button', { name: 'Logs' }))
    expect(screen.getByRole('tab', { name: 'Logs' }).getAttribute('aria-selected')).toBe('true')
    cleanup()
    stub(POD_DETAIL)
    render('pod', false)
    await screen.findAllByText('CrashLoopBackOff')
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('opens the Deployment that owns the pod, not the ReplicaSet', async () => {
    stub(POD_DETAIL)
    const { onOpenRelated } = render('pod')
    fireEvent.click(await screen.findByRole('button', { name: 'Open Deployment web' }))
    expect(onOpenRelated).toHaveBeenCalledWith('deployment', expect.objectContaining({ name: 'web', namespace: 'shop', uid: '' }))
    expect(screen.queryByRole('button', { name: 'Open ReplicaSet web-7d4b9c' })).toBeNull()
  })

  it('folds the conditions, labels and annotations', async () => {
    stub(POD_DETAIL)
    render('pod')
    expect((await screen.findByRole('button', { name: /^Conditions/ })).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('button', { name: /^Labels/ }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('button', { name: /^Containers/ }).getAttribute('aria-expanded')).toBe('true')
  })

  it('lists the pods of a Deployment, each opening, and its actions', async () => {
    stub(DEPLOY_DETAIL)
    const { onOpenRelated, onWorkloadAction } = render('deployment')
    const pods = await screen.findByRole('list', { name: 'Pods' })
    expect(within(pods).getAllByRole('button')).toHaveLength(2)
    expect(within(pods).getByText('CrashLoopBackOff')).toBeTruthy()
    fireEvent.click(within(pods).getByRole('button', { name: /^web-2/ }))
    expect(onOpenRelated).toHaveBeenCalledWith('pod', expect.objectContaining({ name: 'web-2', namespace: 'shop', uid: 'p2', summary: expect.objectContaining({ phase: 'Running', reason: 'CrashLoopBackOff' }) }))
    for (const a of ['Restart', 'Scale', 'Roll back']) expect(screen.getByRole('button', { name: a })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Scale' }))
    expect(onWorkloadAction).toHaveBeenCalledWith('scale', expect.objectContaining({ name: 'web' }))
  })

  it('reads the detail again on refresh', async () => {
    const fetchMock = stub(DEPLOY_DETAIL)
    render('deployment')
    await screen.findByRole('list', { name: 'Pods' })
    const before = fetchMock.mock.calls.filter(c => String(c[0]).includes('/resources?')).length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(fetchMock.mock.calls.filter(c => String(c[0]).includes('/resources?')).length).toBe(before + 1))
  })

  it('serves a pod opened from a link as fully as one opened from the table', async () => {
    const fetchMock = stub(POD_DETAIL)
    render('pod', true, '')
    expect(await screen.findByRole('button', { name: 'Terminal' })).toBeTruthy()
    const events = fetchMock.mock.calls.map(c => String(c[0])).find(u => u.includes('/events'))!
    expect(events).toContain('name=web-7d4b9c-x2k')
    expect(events).not.toContain('uid=')
  })

  it('reads a node readiness from its detail, opened from a static pod', async () => {
    stub({ ...POD_DETAIL, ref: { kind: 'node', name: 'k8s-lot1-cp', uid: 'n' } as never, containers: undefined, owners: [], summary: { ready: 'True', unschedulable: 'false' } })
    render('node', false, '')
    expect((await screen.findAllByText('Ready')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Not Ready')).toBeNull()
  })

  it('heads the pod with the reason the list gives, and flags a running container that is not ready', async () => {
    stub({ ...POD_DETAIL, summary: { phase: 'Pending', ready: '0/1', reason: 'Unschedulable' }, containers: [{ ...POD_DETAIL.containers![0], waiting: undefined, lastExit: undefined, state: 'unknown', restartCount: 0 }] })
    render('pod')
    expect(await screen.findByText('Unschedulable')).toBeTruthy()
    cleanup()
    stub({ ...POD_DETAIL, summary: { phase: 'Running', ready: '0/1' }, containers: [{ ...POD_DETAIL.containers![0], waiting: undefined, lastExit: undefined, state: 'running', restartCount: 0 }] })
    render('pod')
    expect(await screen.findByText(/app: running but not ready/)).toBeTruthy()
  })

  it('shows a container that ran to its end as completed, not as not ready', async () => {
    stub({ ...POD_DETAIL, summary: { phase: 'Succeeded', ready: '0/1' }, containers: [{ ...POD_DETAIL.containers![0], ready: false, waiting: undefined, state: 'terminated:Completed', lastExit: { reason: 'Completed', exitCode: 0 } }] })
    render('pod')
    const card = await screen.findByRole('group', { name: 'app' })
    expect(within(card).getByText('Completed')).toBeTruthy()
    expect(within(card).queryByText('Not ready')).toBeNull()
  })

  it('keeps the drawer filled while it refreshes', async () => {
    stub(DEPLOY_DETAIL)
    render('deployment')
    await screen.findByRole('list', { name: 'Pods' })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(screen.getByRole('list', { name: 'Pods' })).toBeTruthy()
  })

  it('says the value was copied', async () => {
    stub(POD_DETAIL)
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } })
    render('pod')
    fireEvent.click(await screen.findByRole('button', { name: 'Copy k8s-lot1-w1' }))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
  })

  it('draws a quota as bars, names the role of a binding and opens the rights of its subjects', async () => {
    const onOpenRelated = vi.fn()
    const onOpenAccess = vi.fn()
    stub({
      ref: { kind: 'rolebinding', namespace: 'shop', name: 'deployer', uid: 'b1' },
      createdAt: '', labels: {}, annotations: {}, summary: {}, yaml: '',
      sections: [{ title: 'quota', bars: [{ label: 'pods', used: '2', hard: '4', ratio: 0.5 }] }],
      roleRef: { kind: 'ClusterRole', name: 'edit' },
      subjects: [{ kind: 'ServiceAccount', name: 'ci', namespace: 'shop', key: 'sa:shop/ci' }],
    })
    renderWithProviders(
      <ResourceDrawer
        clusterId="c1"
        kind={kindByApiKind('rolebinding')!}
        item={item('rolebinding', 'deployer')}
        onClose={vi.fn()}
        onOpenRelated={onOpenRelated}
        onOpenAccess={onOpenAccess}
      />,
    )
    await waitFor(() => expect(screen.getByText('2 / 4')).toBeInTheDocument())
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
    fireEvent.click(screen.getByRole('button', { name: /ClusterRole\/edit/ }))
    expect(onOpenRelated).toHaveBeenCalledWith('clusterrole', expect.objectContaining({ kind: 'clusterrole', name: 'edit' }))
    fireEvent.click(screen.getByRole('button', { name: /view rights/i }))
    expect(onOpenAccess).toHaveBeenCalledWith('sa:shop/ci')
  })

  describe('port-forward', () => {
    const SERVICE_DETAIL: ResourceDetail = {
      ref: { kind: 'service', namespace: 'shop', name: 'web', uid: 's1' } as never,
      createdAt: '', labels: {}, annotations: {}, summary: {}, yaml: '',
      sections: [{ title: 'ports', table: { columns: ['name', 'port', 'targetPort', 'protocol', 'nodePort'], rows: [['http', '8080', '80', 'TCP', '0'], ['dns', '53', '53', 'UDP', '0']] } }],
    }

    function open(kind: 'pod' | 'service', offer?: { relayEnabled: boolean }, name = kind === 'pod' ? 'web-7d4b9c-x2k' : 'web') {
      const onOpenUserAccess = vi.fn()

      renderWithProviders(
        <ResourceDrawer
          clusterId="c1"
          kind={kindByApiKind(kind)!}
          item={item(kind, name)}
          onClose={vi.fn()}
          portForward={offer ? { clusterName: 'lab-rke2', onOpenUserAccess, ...offer } : undefined}
        />,
      )

      return { onOpenUserAccess }
    }

    it('offers the command of a Service port, through the cluster kubectl relay', async () => {
      // The detail and the events of the drawer, and the relay access its dialog reads.
      const answer = (url: string): unknown => {
        if (url.endsWith('/relay')) return { enabled: true, https: true, token: null }

        return url.includes('/events') ? { items: [] } : { detail: SERVICE_DETAIL }
      }

      vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => answer(url) })))
      open('service', { relayEnabled: true })
      fireEvent.click(await screen.findByRole('button', { name: 'Port-forward' }))
      const dialog = within(await screen.findByRole('dialog'))

      expect((await dialog.findByTestId('pf-command')).textContent).toBe('kubectl --kubeconfig lab-rke2-proxcenter.kubeconfig -n shop port-forward svc/web 8080:8080')
      // The UDP port is not one kubectl forwards: a single port, no list.
      expect(dialog.queryByRole('combobox')).toBeNull()
    })

    it('offers it on a running pod with a TCP port', async () => {
      stub(POD_DETAIL)
      open('pod', { relayEnabled: true })
      expect(await screen.findByRole('button', { name: 'Port-forward' })).toBeEnabled()
    })

    it('greys it and says why when the relay of the cluster is off', async () => {
      stub(SERVICE_DETAIL)
      open('service', { relayEnabled: false })
      const button = await screen.findByRole('button', { name: 'Port-forward' })

      expect(button).toBeDisabled()
      fireEvent.mouseOver(button.parentElement!)
      expect(await screen.findByText(/The kubectl relay is off for this cluster, and port-forward goes through it\./)).toBeInTheDocument()
    })

    it('does not offer it where the explorer does not, on a pod that is not running, or without a TCP port', async () => {
      stub(SERVICE_DETAIL)
      open('service')
      await screen.findByText('8080')
      expect(screen.queryByRole('button', { name: 'Port-forward' })).toBeNull()
      cleanup()

      stub({ ...POD_DETAIL, summary: { phase: 'Pending' } })
      open('pod', { relayEnabled: true })
      await screen.findByText('8080/TCP')
      expect(screen.queryByRole('button', { name: 'Port-forward' })).toBeNull()
      cleanup()

      stub({ ...SERVICE_DETAIL, sections: [{ title: 'ports', table: { columns: ['name', 'port', 'targetPort', 'protocol', 'nodePort'], rows: [['dns', '53', '53', 'UDP', '0']] } }] })
      open('service', { relayEnabled: true })
      await screen.findAllByText('53')
      expect(screen.queryByRole('button', { name: 'Port-forward' })).toBeNull()
    })
  })

  it('a Deployment is edited by the form or in its YAML; a member who only reads sees both greyed, with the reason', async () => {
    const mount = (props: Partial<Parameters<typeof ResourceDrawer>[0]>) => {
      const onEditForm = vi.fn()
      stub(DEPLOY_DETAIL)
      renderWithProviders(<ResourceDrawer clusterId="c1" kind={kindByApiKind('deployment')!} item={item('deployment', 'web')} canManage onClose={vi.fn()} onWorkloadAction={vi.fn()} onEditForm={onEditForm} {...props} />)
      return onEditForm
    }
    const onEditForm = mount({})
    const edit = await screen.findByRole('button', { name: 'Edit' }) as HTMLButtonElement
    expect(edit.disabled).toBe(false)
    // In the row of the workload's actions, as wide as its neighbours.
    expect(edit.closest('[data-actions]')).not.toBeNull()
    fireEvent.click(edit)
    expect(onEditForm).toHaveBeenCalledWith(expect.objectContaining({ name: 'web', namespace: 'shop' }))
    fireEvent.click(screen.getByRole('tab', { name: 'YAML' }))
    expect((screen.getByRole('button', { name: 'Edit YAML' }) as HTMLButtonElement).disabled).toBe(false)

    cleanup()
    const blocked = mount({ canApply: false })
    const greyed = await screen.findByRole('button', { name: 'Edit' }) as HTMLButtonElement
    expect(greyed.disabled).toBe(true)
    expect(greyed.parentElement?.getAttribute('aria-label')).toMatch(/Read only: changing this takes the cluster's kubectl relay on/)
    fireEvent.click(screen.getByRole('tab', { name: 'YAML' }))
    expect((screen.getByRole('button', { name: 'Edit YAML' }) as HTMLButtonElement).disabled).toBe(true)
    expect(blocked).not.toHaveBeenCalled()

    // Not a Deployment, or no right to manage: no form.
    cleanup()
    stub(POD_DETAIL)
    renderWithProviders(<ResourceDrawer clusterId="c1" kind={kindByApiKind('pod')!} item={item('pod', 'web-7d4b9c-x2k')} canManage onClose={vi.fn()} onWorkloadAction={vi.fn()} onEditForm={vi.fn()} />)
    await screen.findByRole('button', { name: 'Delete' })
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    cleanup()
    stub(DEPLOY_DETAIL)
    renderWithProviders(<ResourceDrawer clusterId="c1" kind={kindByApiKind('deployment')!} item={item('deployment', 'web')} canManage={false} onClose={vi.fn()} onEditForm={vi.fn()} />)
    await screen.findByText('web-1')
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })
})
