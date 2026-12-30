import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { TrafficNode } from '@/lib/k8s/traffic/model'
import { PolicySuggestionDialog } from './PolicySuggestionDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const SUGGESTION = {
  namespace: 'shop', workload: 'catalog', name: 'pxc-catalog-ingress', since: 1_700_000_000_000, until: 1_700_000_060_000, window: '24h',
  policy: { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'pxc-catalog-ingress' }, spec: { ingress: [] } },
  allowed: [{ id: 'w:shop/Deployment/storefront', name: 'storefront', namespace: 'shop', ports: ['TCP/80'] }, { id: 'w:mon//prom', name: 'prom', namespace: 'mon', ports: [] }],
  excluded: [] as unknown[],
  skipped: [{ id: 'i:host', name: 'host', reason: 'identity' }, { id: 'i:unmeshed', name: 'unmeshed', reason: 'unmeshed' }],
}
const nodes = new Map<string, TrafficNode>([['i:host', { id: 'i:host', kind: 'identity', name: 'host', identity: 'host', system: true }]])
const labelOf = (n: TrafficNode | undefined, id: string) => (n?.kind === 'identity' ? `identity ${n.name}` : id)

function stub(answer: (url: string, init?: RequestInit) => { status?: number; body: unknown }) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const a = answer(url, init)
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const render = (canManage = true, onApplied = vi.fn()) => renderWithProviders(
  <PolicySuggestionDialog clusterId="c1" namespace="shop" workload="catalog" canManage={canManage} nodes={nodes} labelOf={labelOf} onClose={vi.fn()} onApplied={onApplied} />,
)

describe('PolicySuggestionDialog', () => {
  it('shows what the policy allows and cannot name, and its YAML', async () => {
    const fetchMock = stub(() => ({ body: SUGGESTION }))
    render(false)
    expect(await screen.findByText('pxc-catalog-ingress')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/traffic/policy?namespace=shop&workload=catalog', expect.anything())
    expect(screen.getByText('Allowed (2)')).toBeTruthy()
    expect(screen.getByText('TCP/80')).toBeTruthy()
    expect(screen.getByText('Every port (seen by Istio only)')).toBeTruthy()
    expect(screen.getByText('identity host')).toBeTruthy()
    expect(screen.getByText('identity unmeshed')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'YAML' }))
    expect(await screen.findByText(/kind: NetworkPolicy/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()
  })

  it('asks again without a source left out, applies once checked, and says it is done', async () => {
    const onApplied = vi.fn()
    const fetchMock = stub((url, init) => {
      if (init?.method === 'POST') return { body: { name: 'pxc-catalog-ingress', replaced: true } }
      return { body: url.includes('exclude') ? { ...SUGGESTION, allowed: [SUGGESTION.allowed[1]], excluded: [SUGGESTION.allowed[0]] } : SUGGESTION }
    })
    render(true, onApplied)
    await screen.findByText('pxc-catalog-ingress')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow storefront' }))
    expect(await screen.findByText('Refused once applied')).toBeTruthy()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/k8s/clusters/c1/traffic/policy?namespace=shop&workload=catalog&exclude=w%3Ashop%2FDeployment%2Fstorefront', expect.anything())
    const apply = screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: 'I checked the allowed sources' }))
    fireEvent.click(apply)
    expect(await screen.findByText('Policy pxc-catalog-ingress replaced.')).toBeTruthy()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(String(post[1]!.body))).toEqual({ namespace: 'shop', workload: 'catalog', exclude: ['w:shop/Deployment/storefront'] })
    expect(onApplied).toHaveBeenCalled()
  })

  it('claims nothing applied when the demo turns the write down (its own warning says so)', async () => {
    const onApplied = vi.fn()
    stub((_url, init) => (init?.method === 'POST' ? { body: { success: true, demo: true, message: 'Action disabled in demo mode' } } : { body: SUGGESTION }))
    render(true, onApplied)
    await screen.findByText('pxc-catalog-ingress')
    fireEvent.click(screen.getByRole('checkbox', { name: 'I checked the allowed sources' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByText(/applied\.|replaced\./)).toBeNull()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('says why there is no suggestion or why applying failed, and when nothing would get in', async () => {
    stub(() => ({ status: 422, body: { error: 'no_selector' } }))
    render()
    expect(await screen.findByText(/uses expressions/)).toBeTruthy()
    cleanup()
    stub((_url, init) => (init?.method === 'POST' ? { status: 409, body: { error: 'foreign_policy' } } : { body: { ...SUGGESTION, allowed: [] } }))
    render()
    expect(await screen.findByText(/would refuse everything coming in/)).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'I checked the allowed sources' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(await screen.findByText(/that ProxCenter did not create/)).toBeTruthy()
  })
})
