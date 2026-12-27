/** The strategy, the scope and the pattern of the LDAP mapping rows (roadmap#59). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

import LdapConfigTab from './LdapConfigTab'

const ROLES = [
  { id: 'role_viewer', name: 'Viewer', is_system: true },
  { id: 'role_vm_user', name: 'VM User', is_system: true },
  { id: 'role_super_admin', name: 'Super Admin', is_system: true },
]
const INVENTORY = { clusters: [{ id: 'c1', name: 'Lab', nodes: [{ node: 'pve1', guests: [{ vmid: 1, type: 'qemu', tags: 'web' }] }] }] }
const PER_VM = { group: 'vm-*', role: 'role_vm_user', pattern: true, scope: 'tag', target: '*' }

let saved: any = null

function serve(mapping: unknown[], strategy = 'first_match', diagnosis: unknown = {}) {
  saved = null
  const json = (body: unknown) => new Response(JSON.stringify(body))
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/ldap' && init?.method === 'PUT') {
      saved = JSON.parse(String(init.body))
      return json({ success: true })
    }
    if (url === '/api/v1/auth/ldap') {
      return json({ data: { enabled: true, url: 'ldap://x', group_role_mapping: JSON.stringify(mapping), group_mapping_strategy: strategy, default_role: 'role_viewer' } })
    }
    if (url === '/api/v1/rbac/roles') return json({ data: ROLES })
    if (url === '/api/v1/inventory') return json({ data: INVENTORY })
    if (url === '/api/v1/auth/ldap/diagnose') return json({ success: true, data: diagnosis })
    throw new Error(`unexpected ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const save = async () => {
  fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
  await waitFor(() => expect(saved).not.toBeNull())
  return JSON.parse(saved.group_role_mapping)
}
const scopeSelect = () => document.querySelectorAll<HTMLElement>('[role="combobox"]')

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('LdapConfigTab mapping rows', () => {
  it('sends an untouched mapping back unchanged, without reading the inventory', async () => {
    const fetchMock = serve([{ group: 'ops', role: 'role_viewer' }])
    renderWithProviders(<LdapConfigTab />)
    await screen.findByDisplayValue('ops')
    expect(await save()).toEqual([{ group: 'ops', role: 'role_viewer' }])
    expect(saved.group_mapping_strategy).toBe('first_match')
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/v1/inventory')).toBe(false)
  })

  it('turns a typed * into a pattern and saves the scope with its target', async () => {
    serve([{ group: 'ops', role: 'role_vm_user' }])
    renderWithProviders(<LdapConfigTab />)
    fireEvent.change(await screen.findByDisplayValue('ops'), { target: { value: 'vm-*' } })
    const scope = [...scopeSelect()].find(el => el.textContent === 'Inherited from role')!
    fireEvent.mouseDown(scope)
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Tag'))
    fireEvent.change(await screen.findByRole('combobox', { name: 'Tag' }), { target: { value: ' * ' } })
    expect(await save()).toEqual([PER_VM])
  })

  it('saves the strategy, and says the default role is then unused', async () => {
    serve([{ group: 'ops', role: 'role_viewer' }])
    renderWithProviders(<LdapConfigTab />)
    await screen.findByDisplayValue('ops')
    expect(screen.getByText('Role assigned when no group mapping matches')).toBeTruthy()
    const strategy = [...scopeSelect()].find(el => el.textContent === 'Keep the first matching role')!
    fireEvent.mouseDown(strategy)
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Combine every matching role'))
    expect(await screen.findByText(/^Not used: this mapping combines roles/)).toBeTruthy()
    await save()
    expect(saved.group_mapping_strategy).toBe('cumulative')
  })

  it('drops the scope of a row given a role that ignores it', async () => {
    serve([{ ...PER_VM }])
    renderWithProviders(<LdapConfigTab />)
    await screen.findByDisplayValue('vm-*')
    const role = [...scopeSelect()].find(el => el.textContent === 'VM User')!
    fireEvent.mouseDown(role)
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Super Admin'))
    expect(await save()).toEqual([{ group: 'vm-*', role: 'role_super_admin', pattern: true }])
  })

  it('shows each grant of the diagnostic, and the targets nothing carries', async () => {
    const grant = (target: string) => ({ roleId: 'role_vm_user', group: `vm-${target}`, scope: 'tag', target })
    serve([PER_VM], 'cumulative', {
      lookup: { status: 'found', match_count: 1 },
      evaluation: { blocker: null, subject: { dn: 'uid=a', name: 'a', email: 'a@x', groups: [] }, allowedGroup: null, hints: [], role: { matchedGroup: null, roleId: null, defaultRoleId: 'role_viewer', nestedOnly: [], grants: [grant('web'), grant('gone')] } },
      account: null,
    })
    renderWithProviders(<LdapConfigTab />)
    await screen.findByDisplayValue('vm-*')
    fireEvent.change(screen.getByTestId('ldap-diag-username'), { target: { value: 'a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Look up user' }))
    const list = await screen.findByTestId('ldap-diag-role')
    await waitFor(() => expect(list.textContent).toContain('VM User on Tag web, from the group vm-web (1 VM(s))'))
    expect(list.textContent).toContain('from the group vm-gone (not found in the inventory)')
  })
})
