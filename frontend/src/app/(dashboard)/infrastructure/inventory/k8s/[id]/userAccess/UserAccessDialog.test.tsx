import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

// The re-authentication dialog has its own tests: here it hands back both factors at once.
vi.mock('@/components/profile/TwoFactorReauthDialog', () => ({
  default: ({ open, onConfirm }: { open: boolean; onConfirm: (c: { password?: string; totpCode: string }) => void }) =>
    (open ? <button onClick={() => onConfirm({ password: 'pw', totpCode: '123456' })}>confirm both factors</button> : null),
}))

import { UserAccessDialog } from './UserAccessDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const BASE = '/api/v1/k8s/clusters/c1/user-access'
const status = (over: Record<string, unknown> = {}) => ({
  enabled: true, ttlHours: 8, twoFactor: true, passwordRequired: true,
  grants: { cluster: null, namespaces: { 'web-prod': 'admin', 'web-dev': 'view' } }, limit: null, access: null, canManage: false, accesses: null, ...over,
})

type Reply = { status: number; body: unknown }
function stub(get: unknown, writes: Record<string, Reply> = {}, limits: unknown = { limits: [], candidates: [] }) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') return { ok: true, status: 200, json: async () => (url === `${BASE}/limits` ? limits : get) }
    const r = writes[`${method} ${url}`] ?? { status: 200, body: {} }
    return { ok: r.status < 400, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const sent = (f: ReturnType<typeof stub>, method: string) => {
  const call = f.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === method)!
  return { url: call[0], body: JSON.parse(String((call[1] as RequestInit).body ?? 'null')) }
}
const show = () => renderWithProviders(<UserAccessDialog clusterId='c1' clusterName='prod' onClose={vi.fn()} initialMode='direct' />)

describe('UserAccessDialog', () => {
  it('says what the rights give, and creates the kubeconfig after both factors, shown once', async () => {
    const f = stub(status(), { [`POST ${BASE}`]: { status: 201, body: { kubeconfig: 'apiVersion: v1', expiresAt: '2026-12-09T18:00:00.000Z' } } })
    show()
    const lines = within(await screen.findByTestId('access-grants'))
    // One row per namespace, its role in a chip, the role's meaning on hover.
    expect(lines.getByText('web-prod')).toBeTruthy()
    expect(lines.getByText('Owner')).toBeTruthy()
    expect(lines.getByText('web-dev')).toBeTruthy()
    expect(lines.getByText('Read-only')).toBeTruthy()
    expect(screen.getByText('None in use')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Create my kubeconfig' }))
    fireEvent.click(screen.getByText('confirm both factors'))
    const issued = within(await screen.findByTestId('issued'))
    expect(issued.getByRole('button', { name: 'Download' })).toBeTruthy()
    expect(issued.getByText(/shown once and kept nowhere/)).toBeTruthy()
    expect(sent(f, 'POST')).toEqual({ url: BASE, body: { password: 'pw', totpCode: '123456' } })
    // The kubeconfig itself is never printed in the page.
    expect(screen.queryByText(/apiVersion/)).toBeNull()
  })

  it('says why it is refused', async () => {
    stub(status(), { [`POST ${BASE}`]: { status: 401, body: { error: 'reauth_failed' } } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Create my kubeconfig' }))
    fireEvent.click(screen.getByText('confirm both factors'))
    expect(await screen.findByText('Wrong password or code.')).toBeTruthy()
    expect(screen.queryByTestId('issued')).toBeNull()
  })

  it('offers nothing when the cluster has it off, without a second factor, or without a right', async () => {
    stub(status({ enabled: false }))
    show()
    expect(await screen.findByText(/Personal kubectl accesses are off for this cluster. Ask an administrator/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Create my kubeconfig' })).toBeNull()
    cleanup()
    stub(status({ twoFactor: false }))
    show()
    expect(await screen.findByText(/Two-factor authentication is required/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Create my kubeconfig' }) as HTMLButtonElement).disabled).toBe(true)
    cleanup()
    stub(status({ grants: { cluster: null, namespaces: {} } }))
    show()
    expect(await screen.findByText('Your rights give no kubectl access to this cluster.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Create my kubeconfig' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the access held and takes it back', async () => {
    const f = stub(status({ access: { userId: 'u1', userEmail: 'ann@lab', grants: { cluster: null, namespaces: {} }, state: 'active', lastError: null, issuedAt: '', expiresAt: '2026-12-09T18:00:00.000Z' } }),
      { [`DELETE ${BASE}`]: { status: 200, body: { revoked: true, pending: true } } })
    show()
    expect(await screen.findByText(/^Active until /)).toBeTruthy()
    fireEvent.click(within(await screen.findByTestId('my-access')).getByRole('button', { name: 'Revoke' }))
    expect(await screen.findByText(/the revocation is pending and tried again/)).toBeTruthy()
    expect(f.mock.calls.some(([u, i]) => u === BASE && (i as RequestInit)?.method === 'DELETE')).toBe(true)
    expect(screen.getByRole('button', { name: 'Create a new kubeconfig' })).toBeTruthy()
  })

  it('an administrator turns it on only after the warning, sets the lifetime, and revokes an access', async () => {
    const f = stub(status({
      enabled: false, canManage: true, grants: { cluster: 'cluster-admin', namespaces: {} },
      accesses: [{ userId: 'u2', userEmail: 'bob@lab', grants: { cluster: null, namespaces: { web: 'edit' } }, state: 'revoke_pending', lastError: 'unreachable', issuedAt: '', expiresAt: '2026-12-09T18:00:00.000Z' }],
    }))
    show()
    expect(await screen.findByText('Whole cluster')).toBeTruthy()
    expect(within(screen.getByTestId('access-grants')).getByText('Administrator')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Offer personal kubectl accesses on this cluster'))
    expect(f.mock.calls.some(([, i]) => (i as RequestInit)?.method === 'PATCH')).toBe(false)
    expect(within(screen.getByTestId('enable-warning')).getByText(/ProxCenter does not see those calls/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(sent(f, 'PATCH')).toEqual({ url: `${BASE}/settings`, body: { enabled: true } }))
    const access = within(screen.getByTestId('access-row'))
    expect(access.getByText('bob@lab')).toBeTruthy()
    expect(access.getByText('Revocation pending')).toBeTruthy()
    expect(access.getByText(/^Namespaces: web · until /)).toBeTruthy()
    fireEvent.click(access.getByRole('button', { name: 'Revoke this access' }))
    await waitFor(() => expect(f.mock.calls.some(([u, i]) => u === `${BASE}?user=u2` && (i as RequestInit)?.method === 'DELETE')).toBe(true))
  })

  it('tells a user its kubeconfig is limited to reading by an administrator', async () => {
    stub(status({ limit: 'read', grants: { cluster: null, namespaces: { 'web-prod': 'view' } } }))
    show()
    expect(within(await screen.findByTestId('access-grants')).getByText('Read-only')).toBeTruthy()
    expect(screen.getByTestId('limited-read').textContent).toMatch(/Limited to reading by an administrator/)
    expect(screen.getByRole('button', { name: 'Create my kubeconfig' })).toBeTruthy()
  })

  it('offers no kubeconfig to a user whose access an administrator turned off', async () => {
    stub(status({ limit: 'none', grants: { cluster: null, namespaces: {} } }))
    show()
    expect((await screen.findByTestId('limited-none')).textContent).toMatch(/turned off your kubectl access/)
    expect(screen.queryByTestId('access-grants')).toBeNull()
    expect(screen.queryByText('Your kubeconfig')).toBeNull()
    expect(screen.queryByRole('button', { name: /kubeconfig/ })).toBeNull()
  })

  it('an administrator limits a user, changes and takes off a limit', async () => {
    const f = stub(status({ canManage: true, accesses: [] }), {}, {
      limits: [{ userId: 'u2', userEmail: 'bob@lab', userName: null, limit: 'read', setBy: 'a', updatedAt: '' }],
      candidates: [{ id: 'u2', email: 'bob@lab', name: null }, { id: 'u3', email: 'cid@lab', name: 'Cid' }],
    })
    show()
    const row = within(await screen.findByTestId('limit-row'))
    expect(row.getByText('bob@lab')).toBeTruthy()
    const puts = () => f.mock.calls.filter(([u, i]) => u === `${BASE}/limits` && (i as RequestInit)?.method === 'PUT').map(([, i]) => JSON.parse(String((i as RequestInit).body)))

    fireEvent.mouseDown(row.getByRole('combobox', { name: 'Limit of bob@lab' }))
    fireEvent.click(await screen.findByRole('option', { name: 'None' }))
    await waitFor(() => expect(puts()).toEqual([{ userId: 'u2', limit: 'none' }]))

    fireEvent.click(within(await screen.findByTestId('limit-row')).getByRole('button', { name: 'Remove the limit' }))
    await waitFor(() => expect(puts()[1]).toEqual({ userId: 'u2', limit: null }))

    fireEvent.click(screen.getByRole('button', { name: 'Limit a user' }))
    const form = within(screen.getByTestId('limit-form'))
    fireEvent.mouseDown(form.getByRole('combobox', { name: 'User' }))
    // A user already limited is not offered again.
    expect(screen.queryByRole('option', { name: 'bob@lab' })).toBeNull()
    fireEvent.click(await screen.findByRole('option', { name: 'Cid (cid@lab)' }))
    fireEvent.click(form.getByRole('button', { name: 'Limit' }))
    await waitFor(() => expect(puts()[2]).toEqual({ userId: 'u3', limit: 'read' }))
  })
})
