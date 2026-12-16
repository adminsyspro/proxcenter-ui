import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { ProjectSummary } from '@/lib/k8s/projects/spec'
import { NamespaceDialog } from '../namespaces/NamespaceDialog'
import { ProjectDialog } from './ProjectDialog'
import { ProjectMembersDialog } from './ProjectMembersDialog'
import { ProjectsView } from './ProjectsView'
import { useProjects, type ProjectsState } from './useProjects'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const web: ProjectSummary = {
  id: 'p1', name: 'web', description: 'Shop team', quota: { cpu: '4', memory: '8Gi', pods: 50 },
  networkIsolation: false, namespaces: ['web-prod'], members: 2, createdAt: '2026-12-09T10:00:00.000Z',
}
const state = (over: Partial<ProjectsState> = {}): ProjectsState => ({ projects: [web], access: null, memberExposure: { nodePort: false, loadBalancer: true }, exposurePolicy: 'off', loading: false, error: false, reload: vi.fn(), ...over })

type Reply = { status: number; body: unknown }
function stub(routes: Record<string, Reply | ((init?: RequestInit) => Reply)>) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const hit = routes[key] ?? routes[url] ?? { status: 200, body: {} }
    const r = typeof hit === 'function' ? hit(init) : hit
    return { ok: r.status < 400, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const bodyOf = (f: ReturnType<typeof stub>, method: string) => {
  const call = f.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === method)!
  return { url: call[0], body: JSON.parse(String((call[1] as RequestInit).body ?? 'null')) }
}

describe('Service exposure allowed to project members', () => {
  const view = (over: Partial<ProjectsState> = {}, canAdmin = true) => {
    const s = state(over)
    renderWithProviders(<ProjectsView clusterId='c1' state={s} namespaces={['web-prod']} canAdmin={canAdmin} canAssign={false} onOpenNamespace={vi.fn()} />)
    return s
  }

  it('an administrator of the cluster opens the setting, changes it and saves: the projects are read again', async () => {
    const f = stub({ 'PATCH /api/v1/k8s/clusters/c1/projects/exposure': { status: 200, body: { memberExposure: { nodePort: true, loadBalancer: true } } } })
    const s = view()
    fireEvent.click(screen.getByRole('button', { name: 'Service exposure allowed to project members' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Service exposure allowed to project members')).toBeTruthy()
    const nodePort = within(dialog).getByRole('checkbox', { name: 'NodePort' }) as HTMLInputElement
    const loadBalancer = within(dialog).getByRole('checkbox', { name: 'LoadBalancer' }) as HTMLInputElement
    expect([nodePort.checked, loadBalancer.checked]).toEqual([false, true])
    // It says what it does not reach: the kubectl console and Helm act as the member.
    expect(within(dialog).getByText(/The kubectl console and Helm act as the member in the cluster/)).toBeTruthy()
    const save = within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(nodePort)
    fireEvent.click(save)
    await waitFor(() => expect(s.reload).toHaveBeenCalled())
    expect(bodyOf(f, 'PATCH')).toEqual({ url: '/api/v1/k8s/clusters/c1/projects/exposure', body: { nodePort: true, loadBalancer: true } })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('says when the cluster holds the members to it too, through its Kyverno rule', async () => {
    stub({})
    view({ exposurePolicy: 'Enforce' })
    fireEvent.click(screen.getByRole('button', { name: 'Service exposure allowed to project members' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/is in Enforce: the cluster holds the members to this setting through kubectl and Helm too/)).toBeTruthy()
    expect(within(dialog).queryByText(/The kubectl console and Helm act as the member/)).toBeNull()
    cleanup()
    view({ exposurePolicy: 'Audit' })
    fireEvent.click(screen.getByRole('button', { name: 'Service exposure allowed to project members' }))
    expect(within(await screen.findByRole('dialog')).getByText(/is in Audit: what kubectl or Helm creates against this setting is reported/)).toBeTruthy()
  })

  it('not saved when the Kyverno rule could not be written: says so and stays open', async () => {
    stub({ 'PATCH /api/v1/k8s/clusters/c1/projects/exposure': { status: 502, body: { error: 'policy_sync_failed' } } })
    const s = view({ exposurePolicy: 'Enforce' })
    fireEvent.click(screen.getByRole('button', { name: 'Service exposure allowed to project members' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'NodePort' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText(/Not saved: the Kyverno rule could not be written with this setting/)).toBeTruthy()
    expect(s.reload).not.toHaveBeenCalled()
    expect(within(dialog).queryByText('The setting could not be saved.')).toBeNull()
  })

  it('says when it could not be saved, and stays open', async () => {
    stub({ 'PATCH /api/v1/k8s/clusters/c1/projects/exposure': { status: 403, body: { error: 'Permission denied: k8s.manage' } } })
    const s = view()
    fireEvent.click(screen.getByRole('button', { name: 'Service exposure allowed to project members' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'LoadBalancer' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText('The setting could not be saved.')).toBeTruthy()
    expect(s.reload).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('is not offered to a project member, nor before the setting is read', () => {
    view({}, false)
    expect(screen.queryByRole('button', { name: 'Service exposure allowed to project members' })).toBeNull()
    cleanup()
    view({ memberExposure: null })
    expect(screen.queryByRole('button', { name: 'Service exposure allowed to project members' })).toBeNull()
  })
})

describe('ProjectsView', () => {
  it('shows a project with its quota, members and namespaces, and opens a namespace', () => {
    const onOpen = vi.fn()
    renderWithProviders(<ProjectsView clusterId='c1' state={state()} namespaces={['web-prod', 'api']} canAdmin canAssign onOpenNamespace={onOpen} />)
    const card = screen.getByTestId('project-web')
    expect(within(card).getByText('Shop team')).toBeTruthy()
    expect(within(card).getByText(/Each namespace: 4 CPU, 8Gi memory, 50 pods · 2 members/)).toBeTruthy()
    fireEvent.click(within(card).getByText('web-prod'))
    expect(onOpen).toHaveBeenCalledWith('web-prod')
  })

  it('a project member reads them only', () => {
    renderWithProviders(<ProjectsView clusterId='c1' state={state()} namespaces={[]} canAdmin={false} canAssign={false} onOpenNamespace={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'New project' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Members' })).toBeNull()
    expect(screen.getByText('The projects you belong to on this cluster, and their namespaces.')).toBeTruthy()
  })

  it('puts a free namespace in a project, never one of Kubernetes nor one already in a project', async () => {
    const s = state()
    const f = stub({ 'POST /api/v1/k8s/clusters/c1/projects/p1/namespaces': { status: 201, body: { added: 'api' } } })
    renderWithProviders(<ProjectsView clusterId='c1' state={s} namespaces={['web-prod', 'api', 'kube-system']} canAdmin canAssign={false} onOpenNamespace={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add a namespace' }))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Namespace' }))
    const options = (await screen.findAllByRole('option')).map(o => o.textContent)
    expect(options).toEqual(['Namespace', 'api'])
    fireEvent.click(screen.getByRole('option', { name: 'api' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(s.reload).toHaveBeenCalled())
    expect(bodyOf(f, 'POST')).toEqual({ url: '/api/v1/k8s/clusters/c1/projects/p1/namespaces', body: { namespace: 'api' } })
  })

  it('says why a namespace cannot go in, and deletes a project once confirmed', async () => {
    const s = state()
    const f = stub({
      'DELETE /api/v1/k8s/clusters/c1/projects/p1/namespaces': { status: 409, body: { error: 'in_other_project' } },
      'DELETE /api/v1/k8s/clusters/c1/projects/p1': { status: 200, body: { deleted: true } },
    })
    renderWithProviders(<ProjectsView clusterId='c1' state={s} namespaces={['web-prod']} canAdmin canAssign={false} onOpenNamespace={vi.fn()} />)
    const chip = within(screen.getByTestId('project-web')).getByText('web-prod').closest('.MuiChip-root')!
    fireEvent.click(chip.querySelector('.MuiChip-deleteIcon')!)
    expect(await screen.findByText('This namespace is already in another project.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(screen.getByText(/Its namespace stays in the cluster, without the project/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' , hidden: false }))
    await waitFor(() => expect(f.mock.calls.some(([u, i]) => u === '/api/v1/k8s/clusters/c1/projects/p1' && (i as RequestInit)?.method === 'DELETE')).toBe(true))
  })

  it('marks an isolated project, tells the namespace added will be isolated, and says where the cluster refused it', async () => {
    const s = state({ projects: [{ ...web, networkIsolation: true }] })
    stub({ 'POST /api/v1/k8s/clusters/c1/projects/p1/namespaces': { status: 201, body: { added: 'api', networkErrors: [{ namespace: 'api', error: 'forbidden' }] } } })
    renderWithProviders(<ProjectsView clusterId='c1' state={s} namespaces={['web-prod', 'api']} canAdmin canAssign={false} onOpenNamespace={vi.fn()} />)
    expect(within(screen.getByTestId('project-web')).getByText('Network isolation')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add a namespace' }))
    expect(screen.getByText(/network isolation applies there at once/)).toBeTruthy()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Namespace' }))
    fireEvent.click(await screen.findByRole('option', { name: 'api' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText(/The cluster refused the network isolation in: api/)).toBeTruthy()
  })

  it('invites to create the first one, and shows its loader in the middle', () => {
    renderWithProviders(<ProjectsView clusterId='c1' state={state({ projects: [] })} namespaces={[]} canAdmin canAssign={false} onOpenNamespace={vi.fn()} />)
    expect(screen.getByText(/No project yet/)).toBeTruthy()
    cleanup()
    renderWithProviders(<ProjectsView clusterId='c1' state={state({ projects: [], loading: true })} namespaces={[]} canAdmin canAssign={false} onOpenNamespace={vi.fn()} />)
    expect(screen.queryByTestId('projects-view')).toBeNull()
  })
})

describe('ProjectDialog', () => {
  it('creates a project with a quota for its namespaces', async () => {
    const f = stub({ 'POST /api/v1/k8s/clusters/c1/projects': { status: 201, body: {} } })
    const onSaved = vi.fn()
    renderWithProviders(<ProjectDialog clusterId='c1' onClose={vi.fn()} onSaved={onSaved} />)
    const create = screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Web' } })
    expect(create.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'web' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Shop team' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Give each of its namespaces a quota' }))
    // A new project is isolated on the network unless unticked.
    expect((screen.getByRole('checkbox', { name: "Accept inbound traffic from the project's namespaces only" }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(create)
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith([]))
    expect(bodyOf(f, 'POST').body).toEqual({ name: 'web', description: 'Shop team', quota: { cpu: '4', memory: '8192Mi', pods: 50 }, networkIsolation: true })
  })

  it('creates one without network isolation when unticked', async () => {
    const f = stub({ 'POST /api/v1/k8s/clusters/c1/projects': { status: 201, body: {} } })
    renderWithProviders(<ProjectDialog clusterId='c1' onClose={vi.fn()} onSaved={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'open' } })
    fireEvent.click(screen.getByRole('checkbox', { name: "Accept inbound traffic from the project's namespaces only" }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(bodyOf(f, 'POST').body.networkIsolation).toBe(false))
  })

  it('switches an existing project to isolation, says it applies at once, and passes on the namespaces the cluster refused', async () => {
    const f = stub({ 'PATCH /api/v1/k8s/clusters/c1/projects/p1': { status: 200, body: { project: web, networkErrors: [{ namespace: 'web-prod', error: 'forbidden' }] } } })
    const onSaved = vi.fn()
    renderWithProviders(<ProjectDialog clusterId='c1' initial={web} onClose={vi.fn()} onSaved={onSaved} />)
    const box = screen.getByRole('checkbox', { name: "Accept inbound traffic from the project's namespaces only" }) as HTMLInputElement
    expect(box.checked).toBe(false)
    fireEvent.click(box)
    expect(screen.getByText(/Applied to its namespace as soon as you save/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(['web-prod']))
    expect(bodyOf(f, 'PATCH').body.networkIsolation).toBe(true)
  })

  it('says it is removed at once when switched off', () => {
    renderWithProviders(<ProjectDialog clusterId='c1' initial={{ ...web, networkIsolation: true }} onClose={vi.fn()} onSaved={vi.fn()} />)
    fireEvent.click(screen.getByRole('checkbox', { name: "Accept inbound traffic from the project's namespaces only" }))
    expect(screen.getByText(/Removed from its namespace as soon as you save/)).toBeTruthy()
  })

  it('changes one, and says why it was refused', async () => {
    const f = stub({ 'PATCH /api/v1/k8s/clusters/c1/projects/p1': { status: 409, body: { error: 'conflict' } } })
    renderWithProviders(<ProjectDialog clusterId='c1' initial={web} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(screen.getByText('Change the project web')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('The cluster already has a project with this name.')).toBeTruthy()
    expect(bodyOf(f, 'PATCH').body).toEqual({ name: 'web', description: 'Shop team', quota: { cpu: '4', memory: '8192Mi', pods: 50 }, networkIsolation: false })
  })
})

describe('ProjectMembersDialog', () => {
  const assignments = {
    data: [
      { id: 'a1', user: { id: 'u1', email: 'ann@lab', name: 'Ann' }, role: { id: 'role_k8s_project_owner', name: 'x' }, scope_type: 'k8s_project', scope_target: 'p1' },
      { id: 'a2', user: { id: 'u2', email: 'bob@lab', name: null }, role: { id: 'role_k8s_viewer', name: 'x' }, scope_type: 'k8s_cluster', scope_target: 'c1' },
    ],
  }

  it('lists the members of this project only, and adds one with a project role', async () => {
    const f = stub({
      'GET /api/v1/rbac/assignments': { status: 200, body: assignments },
      'GET /api/v1/users': { status: 200, body: { data: [{ id: 'u2', email: 'bob@lab', name: null }] } },
      'POST /api/v1/rbac/assignments': { status: 201, body: {} },
    })
    const onChanged = vi.fn()
    renderWithProviders(<ProjectMembersDialog project={web} onClose={vi.fn()} onChanged={onChanged} />)
    const list = await screen.findByTestId('project-members')
    expect(within(list).getByText('Ann (ann@lab)')).toBeTruthy()
    expect(within(list).getByText('Owner')).toBeTruthy()
    expect(within(list).queryByText('bob@lab')).toBeNull()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'User' }))
    fireEvent.click(await screen.findByRole('option', { name: 'bob@lab' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(bodyOf(f, 'POST').body).toEqual({ user_id: 'u2', role_id: 'role_k8s_project_member', scope_type: 'k8s_project', scope_target: 'p1' })
  })

  it('removes a member once confirmed', async () => {
    const f = stub({
      'GET /api/v1/rbac/assignments': { status: 200, body: assignments },
      'GET /api/v1/users': { status: 200, body: { data: [] } },
      'DELETE /api/v1/rbac/assignments/a1': { status: 200, body: {} },
    })
    renderWithProviders(<ProjectMembersDialog project={web} onClose={vi.fn()} onChanged={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove this member' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(f.mock.calls.some(([u, i]) => u === '/api/v1/rbac/assignments/a1' && (i as RequestInit)?.method === 'DELETE')).toBe(true))
  })
})

describe('NamespaceDialog in a project', () => {
  it('a project owner creates in its project: its quota, never privileged', async () => {
    const f = stub({ 'POST /api/v1/k8s/clusters/c1/namespaces': { status: 201, body: { name: 'web-dev', quotaError: null } } })
    renderWithProviders(<NamespaceDialog clusterId='c1' projects={[web]} ownerOnly onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(screen.getByTestId('ns-project-quota').textContent).toContain('4 CPU')
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Pod security' }))
    const levels = (await screen.findAllByRole('option')).map(o => o.textContent ?? '')
    expect(levels.some(l => /Privileged/.test(l))).toBe(false)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'web-dev' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(f).toHaveBeenCalled())
    expect(bodyOf(f, 'POST').body).toMatchObject({ name: 'web-dev', podSecurity: 'baseline', quota: null, project: 'p1' })
  })

  it('an administrator may create outside any project', () => {
    renderWithProviders(<NamespaceDialog clusterId='c1' projects={[web]} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(screen.getByRole('combobox', { name: 'Project' }).textContent).toContain('No project')
  })
})

describe('useProjects', () => {
  it('reads the projects and the access of the caller', async () => {
    stub({ '/api/v1/k8s/clusters/c1/projects': { status: 200, body: { projects: [web], access: { all: true, view: null, manage: null, exec: null, namespaceProjects: null } } } })
    const { result } = renderHook(() => useProjects('c1'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.projects).toEqual([web])
    expect(result.current.access?.all).toBe(true)
  })

  it('says when they cannot be read', async () => {
    stub({ '/api/v1/k8s/clusters/c1/projects': { status: 500, body: {} } })
    const { result } = renderHook(() => useProjects('c1'))
    await waitFor(() => expect(result.current.error).toBe(true))
  })
})
