import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { ResourceListItem } from '@/lib/k8s/types'
import { WorkloadActionDialog } from './WorkloadActionDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const deployment: ResourceListItem = { kind: 'Deployment', namespace: 'metallb-system', name: 'metallb-controller', uid: 'd1', createdAt: '2026-12-06T10:00:00Z', summary: { ready: '1/1' } }

describe('WorkloadActionDialog: scale', () => {
  it('sets the replicas with a slider and a number field starting from the current count', async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ replicas: 3 }) }))
    vi.stubGlobal('fetch', f)
    const onDone = vi.fn()
    renderWithProviders(<WorkloadActionDialog clusterId='c1' action='scale' item={deployment} onClose={vi.fn()} onDone={onDone} />)
    const box = screen.getByTestId('scale-replicas')
    const field = within(box).getByRole('spinbutton', { name: 'Replicas' }) as HTMLInputElement
    expect(field.value).toBe('1')
    expect(within(box).getByRole('slider')).toBeTruthy()
    expect(screen.getByText('Currently 1')).toBeTruthy()
    const scale = screen.getByRole('button', { name: 'Scale' }) as HTMLButtonElement
    expect(scale.disabled).toBe(true)
    fireEvent.change(field, { target: { value: '3' } })
    expect(scale.disabled).toBe(false)
    fireEvent.click(scale)
    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(JSON.parse(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({ action: 'scale', replicas: 3 })
  })

  it('never goes below 0 nor past 1000, whatever is typed', () => {
    vi.stubGlobal('fetch', vi.fn())
    renderWithProviders(<WorkloadActionDialog clusterId='c1' action='scale' item={deployment} onClose={vi.fn()} onDone={vi.fn()} />)
    const field = screen.getByRole('spinbutton', { name: 'Replicas' }) as HTMLInputElement
    fireEvent.change(field, { target: { value: '5000' } })
    expect(field.value).toBe('1000')
    fireEvent.change(field, { target: { value: '-4' } })
    expect(field.value).toBe('0')
  })
})
