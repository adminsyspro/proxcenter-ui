import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { RelaySessionsView } from './RelaySessionsView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const BASE = '/api/v1/k8s/clusters/c1/relay'
const session = (over: Record<string, unknown> = {}) => ({
  id: 'tok1', userId: 'u1', userEmail: 'ann@lab', prefix: 'pxck_abcdefgh', state: 'active',
  issuedAt: new Date(Date.now() - 3600_000).toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  revokedAt: null, revokedBy: null, revokedReason: null, lastUsedAt: new Date().toISOString(), lastIp: '10.0.0.9',
  client: 'kubectl/v1.37.4 (linux/amd64)', calls: 42, lastCallAt: new Date(Date.now() - 60_000).toISOString(),
  streams: [{ id: 's1', kind: 'exec', resource: 'pods', namespace: 'web', name: 'shop', clientIp: '10.0.0.9', startedAt: new Date(Date.now() - 300_000).toISOString() }],
  ...over,
})

function stub(replies: Record<string, unknown>, writes: Record<string, { status: number; body: unknown }> = {}) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method !== 'GET') {
      const r = writes[`${method} ${url}`] ?? { status: 200, body: {} }
      return { ok: r.status < 400, status: r.status, json: async () => r.body }
    }
    const key = Object.keys(replies).find(k => url.startsWith(k))
    return { ok: true, status: 200, json: async () => (key ? replies[key] : {}) }
  })
  vi.stubGlobal('fetch', f)
  return f
}

const active = (sessions: unknown[]) => ({ enabled: true, retentionDays: 90, state: 'active', page: 0, total: sessions.length, sessions })

describe('RelaySessionsView', () => {
  it('shows who holds a token, with which client, its calls and what it keeps open now', async () => {
    stub({ [`${BASE}/sessions?state=active`]: active([session()]) })
    renderWithProviders(<RelaySessionsView clusterId='c1' />)
    const row = within(await screen.findByTestId('relay-session-row'))
    expect(row.getByText('ann@lab')).toBeTruthy()
    expect(row.getByText('kubectl 1.37.4')).toBeTruthy()
    expect(row.getByText('10.0.0.9')).toBeTruthy()
    expect(row.getByText('42')).toBeTruthy()
    expect(row.getByText(/^Terminal · /)).toBeTruthy()
    // The calls are counted, not kept: no journal to open.
    expect(screen.queryByRole('button', { name: /journal/i })).toBeNull()
  })

  it('keeps each session on one line: two open streams shown, the others behind a count', async () => {
    const at = new Date(Date.now() - 60_000).toISOString()
    const streams = ['exec', 'portforward', 'watch', 'logs'].map((kind, i) => ({ id: `s${i}`, kind, resource: 'pods', namespace: 'web', name: `p${i}`, clientIp: '10.0.0.9', startedAt: at }))
    stub({ [`${BASE}/sessions?state=active`]: active([session({ streams, client: null, lastIp: null, lastCallAt: null })]) })
    renderWithProviders(<RelaySessionsView clusterId='c1' />)
    const row = within(await screen.findByTestId('relay-session-row'))
    expect(row.getAllByText(/ · /).length).toBe(2)
    expect(row.getByTestId('more-streams').textContent).toBe('+2')
    expect(row.getByText('no call yet')).toBeTruthy()
    expect(row.getByText('not used yet')).toBeTruthy()
  })

  it('ends a session after a confirmation, then reads the list again', async () => {
    const f = stub({ [`${BASE}/sessions?state=active`]: active([session()]) })
    renderWithProviders(<RelaySessionsView clusterId='c1' />)
    const row = within(await screen.findByTestId('relay-session-row'))
    fireEvent.click(row.getByRole('button', { name: 'End this session' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText(/ann@lab loses this kubeconfig at once, and its open call ends/)).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'End this session' }))
    await waitFor(() => expect(f.mock.calls.some(([u, i]) => u === `${BASE}/sessions/tok1` && (i as RequestInit | undefined)?.method === 'DELETE')).toBe(true))
    await waitFor(() => expect(f.mock.calls.filter(([u]) => String(u).startsWith(`${BASE}/sessions?state=active`)).length).toBeGreaterThan(1))
  })

  it('lists the ended sessions with who ended them', async () => {
    stub({
      [`${BASE}/sessions?state=active`]: active([]),
      [`${BASE}/sessions?state=past`]: { enabled: true, retentionDays: 90, state: 'past', page: 0, total: 1, sessions: [session({ state: 'revoked', revokedAt: new Date().toISOString(), revokedBy: 'admin@lab', streams: [] })] },
    })
    renderWithProviders(<RelaySessionsView clusterId='c1' />)
    expect(await screen.findByText(/Nobody uses kubectl through ProxCenter/)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Ended' }))
    const row = within(await screen.findByTestId('relay-session-row'))
    expect(row.getByText(/revoked by admin@lab/)).toBeTruthy()
    expect(row.queryByRole('button', { name: 'End this session' })).toBeNull()
  })

  it('says the relay is off', async () => {
    stub({ [`${BASE}/sessions?state=active`]: { ...active([]), enabled: false } })
    renderWithProviders(<RelaySessionsView clusterId='c1' />)
    expect(await screen.findByText(/The kubectl relay is off for this cluster/)).toBeTruthy()
  })
})
