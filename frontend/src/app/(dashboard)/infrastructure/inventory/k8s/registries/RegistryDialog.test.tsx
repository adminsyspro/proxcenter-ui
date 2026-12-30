import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import RegistryDialog from './RegistryDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stub(answer: { status: number; body: unknown }) {
  const fetchMock = vi.fn(async () => ({ ok: answer.status < 400, status: answer.status, json: async () => answer.body }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const field = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement

describe('RegistryDialog', () => {
  it('adds a Harbor registry with the fields it needs', async () => {
    const fetchMock = stub({ status: 201, body: { registry: { id: 'g1' } } })
    const onSaved = vi.fn()
    renderWithProviders(<RegistryDialog open editing={null} onClose={vi.fn()} onSaved={onSaved} />)
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(field('Name'), { target: { value: 'harbor-lab' } })
    fireEvent.change(field('Harbor URL'), { target: { value: 'https://harbor.lab' } })
    fireEvent.change(field('User'), { target: { value: 'robot$ci' } })
    fireEvent.change(screen.getByLabelText('Password or robot secret'), { target: { value: 's3cret' } })
    fireEvent.click(save)
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'g1' }))
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/k8s/registries')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ name: 'harbor-lab', kind: 'harbor', username: 'robot$ci', apiUrl: 'https://harbor.lab', insecureSkipTlsVerify: false, secret: 's3cret' })
  })

  it('switches the fields with the type and shows a refusal', async () => {
    stub({ status: 409, body: { error: 'name_taken' } })
    renderWithProviders(<RegistryDialog open editing={null} onClose={vi.fn()} onSaved={vi.fn()} />)
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Type' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Docker Hub' }))
    expect(screen.queryByRole('textbox', { name: 'Harbor URL' })).toBeNull()
    expect(screen.queryByLabelText('CA certificate (PEM)')).toBeNull()
    fireEvent.change(field('Name'), { target: { value: 'hub' } })
    fireEvent.change(field('Namespace'), { target: { value: 'bitnami' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A registry of that name already exists.')).toBeTruthy()
  })

  it('edits a registry: the secret and the CA stay unless replaced, and can be cleared', async () => {
    const fetchMock = stub({ status: 200, body: { registry: { id: 'g1' } } })
    const editing: RegistryPublic = {
      id: 'g1', name: 'gl', kind: 'gitlab', apiUrl: 'https://gitlab.lab', registryHost: 'registry.gitlab.lab', namespace: 'grp', username: 'bot',
      hasSecret: true, hasCa: true, insecureSkipTlsVerify: true, lastCheckAt: null, lastCheckOk: null, lastCheckError: null, createdAt: '',
    }
    renderWithProviders(<RegistryDialog open editing={editing} onClose={vi.fn()} onSaved={vi.fn()} />)
    expect(screen.getByText('Edit the registry')).toBeTruthy()
    expect(field('Registry host').value).toBe('registry.gitlab.lab')
    expect((screen.getByLabelText('Access token') as HTMLInputElement).placeholder).toBe('Unchanged')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remove the stored secret' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/k8s/registries/g1')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(String(init.body))).toMatchObject({ keepCa: true, clearSecret: true, insecureSkipTlsVerify: true, namespace: 'grp' })
  })
})
