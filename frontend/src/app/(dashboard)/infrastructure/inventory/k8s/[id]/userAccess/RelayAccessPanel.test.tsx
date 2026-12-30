import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'

vi.mock('@/components/profile/TwoFactorReauthDialog', () => ({
  default: ({ open, onConfirm }: { open: boolean; onConfirm: (c: { password?: string; totpCode: string }) => void }) =>
    (open ? <button onClick={() => onConfirm({ password: 'pw', totpCode: '123456' })}>confirm both factors</button> : null),
}))

import { UserAccessDialog } from './UserAccessDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const BASE = '/api/v1/k8s/clusters/c1/relay'
const status = (over: Record<string, unknown> = {}) => ({
  enabled: true, ttlHours: 8, retentionDays: 90, https: true, twoFactor: true, passwordRequired: true,
  grants: { cluster: 'view', namespaces: { 'web-prod': 'edit' } }, limit: null, token: null, canManage: false, tokens: null, ...over,
})
const token = (over: Record<string, unknown> = {}) => ({
  id: 't1', userId: 'u1', userEmail: 'ann@lab', prefix: 'pxck_abcdefgh', issuedAt: '2026-12-13T08:00:00.000Z', expiresAt: '2026-12-13T16:00:00.000Z',
  lastUsedAt: '2026-12-13T09:00:00.000Z', lastIp: '10.0.0.9', ...over,
})

type Reply = { status: number; body: unknown }
function stub(get: unknown, writes: Record<string, Reply> = {}) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') return { ok: true, status: 200, json: async () => (url.endsWith('/limits') ? { limits: [], candidates: [] } : get) }
    const r = writes[`${method} ${url}`] ?? { status: 200, body: {} }
    return { ok: r.status < 400, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const show = () => renderWithProviders(<UserAccessDialog clusterId='c1' clusterName='prod' onClose={vi.fn()} />)

describe('the relay tab of the kubectl access dialog', () => {
  it('opens on the relay, says what the rights give, and hands the kubeconfig once after both factors', async () => {
    const f = stub(status(), { [`POST ${BASE}`]: { status: 201, body: { kubeconfig: 'apiVersion: v1', expiresAt: '2026-12-13T18:00:00.000Z' } } })
    show()
    expect(screen.getByRole('tab', { name: 'Through ProxCenter', selected: true })).toBeTruthy()
    const lines = within(await screen.findByTestId('access-grants'))
    expect(lines.getByText('Whole cluster')).toBeTruthy()
    expect(lines.getByText('web-prod')).toBeTruthy()
    expect(screen.getByText(/your rights are checked at every call/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Create my kubeconfig' }))
    fireEvent.click(screen.getByText('confirm both factors'))
    const issued = within(await screen.findByTestId('relay-issued'))
    expect(issued.getByRole('button', { name: 'Download' })).toBeTruthy()
    const post = f.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'POST')!
    expect(post[0]).toBe(BASE)
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ password: 'pw', totpCode: '123456' })
    expect(screen.queryByText(/apiVersion/)).toBeNull()
  })

  it('shows the token in use with its last use, and revokes it', async () => {
    const f = stub(status({ token: token() }))
    show()
    const row = within(await screen.findByTestId('relay-token'))
    expect(row.getByText(/Last used .* from 10\.0\.0\.9/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create a new kubeconfig' })).toBeTruthy()
    fireEvent.click(row.getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(f.mock.calls.some(([u, i]) => u === BASE && (i as RequestInit | undefined)?.method === 'DELETE')).toBe(true))
  })

  it('offers nothing to create while ProxCenter is not served over HTTPS', async () => {
    stub(status({ https: false }))
    show()
    expect(await screen.findByTestId('relay-https')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Create my kubeconfig' })).toBeNull()
  })

  it('says the relay is off, and names the refusal of the cluster when an administrator turns it on', async () => {
    const f = stub(status({ enabled: false, canManage: true, tokens: [] }), { [`PATCH ${BASE}/settings`]: { status: 409, body: { error: 'impersonate_forbidden' } } })
    show()
    expect(await screen.findByText(/You can turn it on below/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Create my kubeconfig' })).toBeNull()
    fireEvent.click(screen.getByLabelText('Offer kubectl through ProxCenter on this cluster'))
    const confirm = within(await screen.findByTestId('relay-enable-confirm'))
    fireEvent.click(confirm.getByRole('button', { name: 'Turn on' }))
    expect(await screen.findByText(/may not impersonate users and groups/)).toBeTruthy()
    const patch = f.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')!
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toEqual({ enabled: true })
  })

  it('gives an administrator the settings on one line each, and a way to the sessions view', async () => {
    const f = stub(status({ canManage: true, tokens: [token({ userId: 'u2', userEmail: 'bob@lab' }), token()] }))
    const open = vi.fn()
    renderWithProviders(<UserAccessDialog clusterId='c1' clusterName='prod' onClose={vi.fn()} onOpenSessions={open} />)
    const admin = within(await screen.findByTestId('relay-admin'))
    expect(admin.getByText('kubectl goes through ProxCenter, which acts as each user.')).toBeTruthy()
    expect(admin.getByRole('combobox', { name: 'Keep ended sessions' })).toBeTruthy()
    expect(within(admin.getByTestId('relay-sessions-count')).getByText('2 sessions in use')).toBeTruthy()
    // The tokens are listed in the sessions view, not here.
    expect(screen.queryByText('bob@lab')).toBeNull()
    fireEvent.click(admin.getByRole('button', { name: 'See sessions' }))
    expect(open).toHaveBeenCalled()
    expect(f).toHaveBeenCalled()
  })

  it('keeps the direct access one tab away', async () => {
    stub(status())
    show()
    await screen.findByTestId('access-grants')
    fireEvent.click(screen.getByRole('tab', { name: 'Direct' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Direct', selected: true })).toBeTruthy())
  })
})
