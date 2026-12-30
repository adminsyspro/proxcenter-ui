import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { MetricsSourceDialog } from './MetricsSourceDialog'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function stub(source: unknown) {
  const f = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true, series: 165 }) }
    if (init?.method === 'PUT') return { ok: true, status: 200, json: async () => ({ source: JSON.parse(String(init.body)) }) }
    return { ok: true, status: 200, json: async () => ({ source, candidates: [{ namespace: 'monitoring', name: 'prometheus-k8s', port: 9090 }] }) }
  })
  vi.stubGlobal('fetch', f)
  return f
}

describe('MetricsSourceDialog', () => {
  it('tests then saves an external Prometheus, keeping the stored token when none is typed', async () => {
    const f = stub({ mode: 'external', externalUrl: 'https://prom.example', hasToken: true, insecureSkipTlsVerify: false })
    const onSaved = vi.fn()
    renderWithProviders(<MetricsSourceDialog open clusterId="c1" onClose={vi.fn()} onSaved={onSaved} />)
    expect(await screen.findByDisplayValue('https://prom.example')).toBeTruthy()
    expect(screen.getByPlaceholderText(/kept/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    expect(await screen.findByText(/165 container series/)).toBeTruthy()
    expect(String(f.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'POST')![0])).toBe('/api/v1/k8s/clusters/c1/metrics/source/test')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    const put = f.mock.calls.find(c => (c[1] as RequestInit | undefined)?.method === 'PUT')!
    expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual(expect.objectContaining({ mode: 'external', externalUrl: 'https://prom.example' }))
    expect(JSON.parse(String((put[1] as RequestInit).body)).token).toBeUndefined()
  })

  it('stops offering the stored token once the address points elsewhere', async () => {
    stub({ mode: 'external', externalUrl: 'https://prom.example', hasToken: true, insecureSkipTlsVerify: false })
    renderWithProviders(<MetricsSourceDialog open clusterId="c1" onClose={vi.fn()} onSaved={vi.fn()} />)
    const field = await screen.findByDisplayValue('https://prom.example')
    fireEvent.change(field, { target: { value: 'https://other.example' } })
    expect(screen.queryByPlaceholderText(/kept/)).toBeNull()
    expect(screen.queryByLabelText(/Remove the stored token/)).toBeNull()
  })

  it('stops offering the stored token once certificate checks are turned off', async () => {
    stub({ mode: 'external', externalUrl: 'https://prom.example', hasToken: true, insecureSkipTlsVerify: false })
    renderWithProviders(<MetricsSourceDialog open clusterId="c1" onClose={vi.fn()} onSaved={vi.fn()} />)
    await screen.findByPlaceholderText(/kept/)
    fireEvent.click(screen.getByLabelText(/Do not verify the certificate/))
    expect(screen.queryByPlaceholderText(/kept/)).toBeNull()
  })

  it('offers the cluster Prometheus services to pick from', async () => {
    stub({ mode: 'auto', hasToken: false, insecureSkipTlsVerify: false })
    renderWithProviders(<MetricsSourceDialog open clusterId="c1" onClose={vi.fn()} onSaved={vi.fn()} />)
    fireEvent.click(await screen.findByRole('radio', { name: /service of the cluster/i }))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Service/ }))
    expect(await screen.findByRole('option', { name: /monitoring\/prometheus-k8s:9090/ })).toBeTruthy()
  })
})
