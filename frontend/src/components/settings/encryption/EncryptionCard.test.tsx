import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import en from '@/messages/en.json'

import EncryptionCard from './EncryptionCard'

const STATUS = {
  provider: { kind: 'appsecret', ref: 'appsecret:v1' },
  activeKid: '0a1b2c3d',
  keys: [{ kid: '0a1b2c3d', state: 'active', createdAt: '2027-01-02T10:00:00.000Z', activatedAt: '2027-01-02T10:01:00.000Z', createdBy: null }],
  remaining: { legacy: 4, unreadable: 0 },
  holders: [{ role: 'frontend', node: 'pxc-ha1', seenAt: '2027-01-02T10:02:00.000Z', kids: ['0a1b2c3d'], writesV2: true }],
  recoveryKey: false,
}

const fetchMock = vi.fn()

function reply(status: number, body: unknown) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
}

function renderCard() {
  return render(
    <NextIntlClientProvider locale='en' messages={en as Record<string, unknown>}>
      <EncryptionCard />
    </NextIntlClientProvider>,
  )
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const e = en.settings.encryption

describe('EncryptionCard', () => {
  it('shows the provider, the active key, what is left to move and the recovery key state', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: STATUS }))
    renderCard()
    expect(await screen.findByText(e.providers.appsecret)).toBeTruthy()
    expect(screen.getByText('0a1b2c3d')).toBeTruthy()
    expect(screen.getByText('4 stored secrets to move to the active key')).toBeTruthy()
    expect(screen.getByText(e.recoveryMissing)).toBeTruthy()
  })

  it('warns about values no key opens', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, remaining: { legacy: 0, unreadable: 2 } } }))
    renderCard()
    expect(await screen.findByText('2 stored values cannot be opened by any key of this install')).toBeTruthy()
    expect(screen.getByText(e.allMoved)).toBeTruthy()
  })

  it('rotates the data key after a confirmation, then reloads', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'POST' ? reply(202, { data: { kid: 'bbbbbbbb' } }) : reply(200, { data: STATUS }))
    renderCard()
    fireEvent.click(await screen.findByRole('button', { name: e.rotate }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: e.rotateConfirm }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/settings/encryption/rotate', expect.objectContaining({ method: 'POST' })))
    await waitFor(() => expect(fetchMock.mock.calls.filter(c => c[0] === '/api/v1/settings/encryption').length).toBeGreaterThanOrEqual(2))
  })

  it('disables the rotation while a new key waits for every process', async () => {
    const waiting = { ...STATUS, keys: [...STATUS.keys, { kid: 'bbbbbbbb', state: 'pending', createdAt: '2027-01-03T10:00:00.000Z', activatedAt: null, createdBy: 'admin-1' }] }
    fetchMock.mockImplementation(() => reply(200, { data: waiting }))
    renderCard()
    expect((await screen.findByRole('button', { name: e.rotate }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the recovery key once, with copy and download, then forgets it', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'POST' ? reply(201, { data: { recoveryKey: 'ABCD-EFGH-IJKL' } }) : reply(200, { data: STATUS }))
    renderCard()
    fireEvent.click(await screen.findByRole('button', { name: e.recoveryCreate }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('ABCD-EFGH-IJKL')).toBeTruthy()
    expect(within(dialog).getByRole('link', { name: e.recoveryDownload }).getAttribute('download')).toBe('proxcenter-recovery-key.txt')
    fireEvent.click(within(dialog).getByRole('button', { name: e.recoverySaved }))
    await waitFor(() => expect(screen.queryByText('ABCD-EFGH-IJKL')).toBeNull())
  })

  it('says why a recovery failed', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'POST' ? reply(400, { error: 'invalid_recovery_key' }) : reply(200, { data: { ...STATUS, recoveryKey: true } }))
    renderCard()
    fireEvent.click(await screen.findByRole('button', { name: e.recover }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText(e.recoverField), { target: { value: 'WRONG' } })
    fireEvent.click(within(dialog).getByRole('button', { name: e.recoverConfirm }))
    expect(await within(dialog).findByText(e.errors.invalid_recovery_key)).toBeTruthy()
  })
})
