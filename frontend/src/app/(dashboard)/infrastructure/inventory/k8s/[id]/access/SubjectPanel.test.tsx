import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import type { AccessGrant, AccessSubject } from '@/lib/k8s/access/model'
import { SubjectPanel } from './SubjectPanel'

afterEach(cleanup)

const SA: AccessSubject = { kind: 'ServiceAccount', name: 'deployer', namespace: 'ci', key: 'sa:ci/deployer', bindings: 1, clusterAdmin: false, sensitive: true, system: false }
const rule = (verbs: string[], resources: string[], sensitive = false) => ({ apiGroups: [''], resources, resourceNames: [], verbs, nonResourceURLs: [], sensitive })
const GRANTS: AccessGrant[] = [
  { binding: { kind: 'RoleBinding', name: 'deployer-edit', namespace: 'ci' }, role: { kind: 'ClusterRole', name: 'edit' }, scope: { namespace: 'ci' }, rules: [rule(['get', 'list'], ['pods']), rule(['get'], ['secrets'], true)] },
  { binding: { kind: 'ClusterRoleBinding', name: 'ro-all' }, role: { kind: 'ClusterRole', name: 'view' }, scope: { cluster: true }, via: 'system:serviceaccounts', rules: [rule(['get'], ['nodes'])] },
  { binding: { kind: 'RoleBinding', name: 'ghost', namespace: 'ci' }, role: { kind: 'Role', name: 'gone', namespace: 'ci', missing: true }, scope: { namespace: 'ci' }, rules: [] },
]

describe('SubjectPanel', () => {
  it('lists each right with its scope, binding, role and the group it comes through', () => {
    renderWithProviders(<SubjectPanel subject={SA} grants={GRANTS} state="ready" onClose={vi.fn()} />)
    expect(screen.getByRole('dialog', { name: 'ci/deployer' })).toBeInTheDocument()
    expect(screen.getAllByText(/namespace ci/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/whole cluster/i)).toBeInTheDocument()
    expect(screen.getByText(/RoleBinding ci\/deployer-edit/)).toBeInTheDocument()
    expect(screen.getByText(/through the group system:serviceaccounts/i)).toBeInTheDocument()
    expect(screen.getByText(/role not found/i)).toBeInTheDocument()
  })

  it('marks a sensitive rule', () => {
    renderWithProviders(<SubjectPanel subject={SA} grants={GRANTS} state="ready" onClose={vi.fn()} />)
    expect(screen.getByLabelText(/sensitive rule/i)).toBeInTheDocument()
  })

  it('puts the sensitive rules of a right first', () => {
    renderWithProviders(<SubjectPanel subject={SA} grants={[GRANTS[0]]} state="ready" onClose={vi.fn()} />)
    const texts = [...document.body.querySelectorAll('li p')].map(p => p.textContent)
    expect(texts.indexOf('secrets')).toBeLessThan(texts.indexOf('pods'))
  })

  it('opens the role in the resource drawer', () => {
    const onOpenRole = vi.fn()
    renderWithProviders(<SubjectPanel subject={SA} grants={GRANTS} state="ready" onClose={vi.fn()} onOpenRole={onOpenRole} />)
    fireEvent.click(screen.getByRole('button', { name: 'ClusterRole/edit' }))
    expect(onOpenRole).toHaveBeenCalledWith({ kind: 'ClusterRole', name: 'edit' })
  })

  it('says when the subject has no right at all', () => {
    renderWithProviders(<SubjectPanel subject={{ ...SA, bindings: 0 }} grants={[]} state="ready" onClose={vi.fn()} />)
    expect(screen.getByText(/no right granted by RBAC/i)).toBeInTheDocument()
  })

  it('says a role could not be read rather than missing', () => {
    renderWithProviders(<SubjectPanel subject={SA} grants={[{ ...GRANTS[2], role: { kind: 'Role', name: 'gone', namespace: 'ci', unknown: true } }]} state="ready" onClose={vi.fn()} />)
    expect(screen.getByText(/role not readable/i)).toBeInTheDocument()
    expect(screen.queryByText(/role not found/i)).toBeNull()
  })
})

