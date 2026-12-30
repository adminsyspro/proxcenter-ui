import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { SWRConfig } from 'swr'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import VdiLicenceAlert from '@/components/license/VdiLicenceAlert'
import type { LicenceUsage } from '@/lib/license/usage/read'
import type { VdiLicenceNow } from '@/lib/vdi/licence'

import LicenseUsageDialog, { type UsageTarget } from './LicenseUsageDialog'

const target: UsageTarget = { kind: 'vdi', scope: '', name: 'ProxCenter VDI', subtitle: 'Option', mark: 'ri-computer-line' }
const vdi: NonNullable<LicenceUsage['vdi']> = { licensed: 50, level: 'over', overDays: 3, until: '2027-12-29T00:00:00Z', term: 'running', growthRefused: null }
const usage: LicenceUsage = {
  kind: 'vdi', now: 54, licensed: 50, highest: { peak: 56, at: '2026-12-30T10:00:00Z' }, days: [{ day: '2026-12-28', peak: 45, licensed: 50 }, { day: '2026-12-30', peak: 56, licensed: 50 }],
  parts: [{ id: 'default', name: 'Default', count: 33 }, { id: 'msp', name: 'Durand', count: 1 }], vdi,
}
const answers = vi.fn<(url: string, init?: RequestInit) => Response>()
const show = (over: Partial<UsageTarget> = {}) => {
  const onClose = vi.fn()
  const shown = { ...target, ...over }
  renderWithProviders(<SWRConfig value={{ revalidateOnMount: true }}><LicenseUsageDialog target={shown} onClose={onClose} /></SWRConfig>)
  return onClose
}

beforeEach(() => {
  answers.mockReset().mockImplementation(() => Response.json({ data: usage }))
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => answers(url, init)))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('LicenseUsageDialog', () => {
  it('shows what is counted, allowed, the highest level and the split', async () => {
    show()
    const dialog = await screen.findByRole('dialog', { name: 'ProxCenter VDI' })
    await within(dialog).findByText('Allowed')
    for (const text of ['54', '50', '56', 'on 12/30/26', '33 users', '1 user', 'Tenant']) expect(within(dialog).getByText(text)).toBeTruthy()
    expect(within(dialog).getByRole('alert').textContent).toContain('VDI license exceeded: 54 users connected out of 50. Nobody is refused.')
  })
  it('shows the same licence again when it is opened again, with the same answer', async () => {
    const at = (shown: UsageTarget | null) => <SWRConfig value={{ revalidateOnMount: true }}><LicenseUsageDialog target={shown} onClose={() => {}} /></SWRConfig>
    const { rerender } = renderWithProviders(at({ ...target }))
    await screen.findByText('Allowed')
    rerender(at(null))
    await waitFor(() => expect(screen.queryByText('Allowed')).toBeNull())
    rerender(at({ ...target }))
    expect(await screen.findByText('Allowed')).toBeTruthy()
  })
  it('asks before it resets the highest level, then reads again', async () => {
    show({ kind: 'proxmox', scope: 'msp 1' })
    fireEvent.click(await screen.findByRole('button', { name: 'Reset the highest level' }))
    expect(answers.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
    const reads = answers.mock.calls.length
    fireEvent.click(await screen.findByRole('button', { name: 'Reset' }))
    await waitFor(() => expect(answers).toHaveBeenCalledWith('/api/v1/license/usage/proxmox/reset?scope=msp%201', { method: 'POST' }))
    await waitFor(() => expect(answers.mock.calls.length).toBeGreaterThan(reads + 1))
  })
  it('says when the reset or the reading failed', async () => {
    answers.mockImplementation((_url, init) => (init?.method === 'POST' ? new Response(null, { status: 500 }) : Response.json({ data: usage })))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Reset the highest level' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Reset' }))
    expect(await screen.findByText('The highest level could not be reset')).toBeTruthy()
    cleanup()
    answers.mockImplementation(() => new Response(null, { status: 503 }))
    show({ kind: 'kubernetes' })
    expect(await screen.findByText('The usage cannot be read')).toBeTruthy()
  })
  it('says unlimited of the nodes, and that the quantity is missing of a VDI key without one', async () => {
    answers.mockImplementation(() => Response.json({ data: { ...usage, licensed: null, vdi: undefined } }))
    show({ kind: 'proxmox', scope: 'primary' })
    expect(await screen.findByText('Unlimited')).toBeTruthy()
    cleanup()
    answers.mockImplementation(() => Response.json({ data: { ...usage, licensed: null, vdi: { ...vdi, licensed: null, level: 'ok' } } }))
    show()
    expect(await screen.findByText('Quantity missing')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('VdiLicenceAlert', () => {
  const now: VdiLicenceNow = { ...vdi, now: 10, highest: usage.highest, level: 'ok' }
  const texts = (licence: Parameters<typeof VdiLicenceAlert>[0]['licence']) => {
    cleanup()
    renderWithProviders(<VdiLicenceAlert licence={licence} link />)
    return screen.queryAllByRole('alert').map(a => a.textContent)
  }
  it('is silent while all is well, and warns before the limit', () => {
    expect(texts(null)).toEqual([])
    expect(texts({ provider: true, ...now })).toEqual([])
    expect(texts({ provider: true, ...now, now: 43, level: 'near' })).toEqual(['43 VDI users connected out of 50.License'])
  })
  it('says what is blocked, and since when', () => {
    expect(texts({ provider: true, ...now, level: 'over', overDays: 12, growthRefused: 'licence_over' })).toEqual([expect.stringContaining('exceeded on 12 of the last 30 days: creating or growing a pool is blocked')])
    expect(texts({ provider: true, ...now, term: 'grace', until: '2026-12-20T12:00:00Z' })).toEqual([expect.stringContaining('ended on 12/20/26. Creating or growing a pool will be blocked from 1/19/27')])
    expect(texts({ provider: true, ...now, term: 'ended', growthRefused: 'licence_ended', level: 'over', now: 54 })).toHaveLength(2)
  })
  it('gives a tenant no figure', () => {
    expect(texts({ provider: false, over: false })).toEqual([])
    expect(texts({ provider: false, over: true })).toEqual(['The VDI license is exceeded.License'])
  })
})
