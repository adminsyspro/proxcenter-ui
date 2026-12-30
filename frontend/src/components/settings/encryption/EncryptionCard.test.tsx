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
  rewrapBlocked: null,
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

  it('shows the logo of the KMS that holds the key-encrypting key', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, provider: { kind: 'scaleway', ref: 'scaleway:fr-par/k', source: 'settings' } } }))
    renderCard()
    const name = await screen.findByText(e.providers.scaleway)
    expect(name.parentElement?.querySelector('img')?.getAttribute('src')).toBe('/images/kms/scaleway.svg')
  })

  it('warns about values no key opens', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, remaining: { legacy: 0, unreadable: 2 } } }))
    renderCard()
    expect(await screen.findByText('2 stored values cannot be opened by any key of this install')).toBeTruthy()
    expect(screen.getByText(e.allMoved)).toBeTruthy()
  })

  it('rotates the data key after a confirmation, then reloads', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? reply(202, { data: { kid: 'bbbbbbbb' } }) : reply(200, { data: STATUS }))
    renderCard()
    fireEvent.click(await screen.findByRole('button', { name: e.rotate }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: e.rotateConfirm }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/settings/encryption/rotate', expect.objectContaining({ method: 'POST' })))
    await waitFor(() => expect(fetchMock.mock.calls.filter(c => c[0] === '/api/v1/settings/encryption').length).toBeGreaterThanOrEqual(2))
  })

  it('says when a cluster moves its secrets, without a spinner nor a reload every few seconds', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const firstKeyFrom = new Date(Date.now() + 20 * 3600_000).toISOString()
    const waiting = {
      ...STATUS, activeKid: null, remaining: {}, firstKeyFrom,
      keys: [{ kid: 'bbbbbbbb', state: 'pending', createdAt: '2027-01-03T10:00:00.000Z', activatedAt: null, createdBy: null }],
    }
    fetchMock.mockImplementation(() => reply(200, { data: waiting }))
    renderCard()
    expect(await screen.findByText(/Stored secrets move to it from .+: update every node of the cluster before then/)).toBeTruthy()
    expect(screen.queryByText(e.allMoved)).toBeNull()
    expect(screen.queryByText(e.noActiveKey)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect((screen.getByRole('button', { name: e.rotate }) as HTMLButtonElement).disabled).toBe(true)
    expect(setIntervalSpy.mock.calls.some(c => c[1] === 5_000)).toBe(false)
    setIntervalSpy.mockRestore()
  })

  it('disables the rotation while a new key waits for every process', async () => {
    const waiting = { ...STATUS, keys: [...STATUS.keys, { kid: 'bbbbbbbb', state: 'pending', createdAt: '2027-01-03T10:00:00.000Z', activatedAt: null, createdBy: 'admin-1' }] }
    fetchMock.mockImplementation(() => reply(200, { data: waiting }))
    renderCard()
    expect((await screen.findByRole('button', { name: e.rotate }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the new key while it waits for every process', async () => {
    const waiting = { ...STATUS, keys: [...STATUS.keys, { kid: 'bbbbbbbb', state: 'pending', createdAt: '2027-01-03T10:00:00.000Z', activatedAt: null, createdBy: 'admin-1' }] }
    fetchMock.mockImplementation(() => reply(200, { data: waiting }))
    renderCard()
    expect(await screen.findByText('New key bbbbbbbb waiting until every process holds it')).toBeTruthy()
    expect(screen.getByRole('progressbar')).toBeTruthy()
  })

  it('disables the rotation until the previous key has retired', async () => {
    const retiring = { ...STATUS, keys: [{ kid: 'cccccccc', state: 'retiring', createdAt: '2027-01-01T10:00:00.000Z', activatedAt: '2027-01-01T10:01:00.000Z', createdBy: null }, ...STATUS.keys] }
    fetchMock.mockImplementation(() => reply(200, { data: retiring }))
    renderCard()
    expect((await screen.findByRole('button', { name: e.rotate }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the previous key while it retires', async () => {
    const retiring = { ...STATUS, keys: [{ kid: 'cccccccc', state: 'retiring', createdAt: '2027-01-01T10:00:00.000Z', activatedAt: '2027-01-01T10:01:00.000Z', createdBy: null }, ...STATUS.keys] }
    fetchMock.mockImplementation(() => reply(200, { data: retiring }))
    renderCard()
    expect(await screen.findByText('Previous key cccccccc retires once nothing is left under it')).toBeTruthy()
    expect(screen.getByRole('progressbar')).toBeTruthy()
  })

  it('shows no progress when no key waits or retires', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: STATUS }))
    renderCard()
    expect(await screen.findByText('0a1b2c3d')).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('follows a rotation until no key waits or retires, then stops reloading', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const pending = { ...STATUS, keys: [...STATUS.keys, { kid: 'bbbbbbbb', state: 'pending', createdAt: '2027-01-03T10:00:00.000Z', activatedAt: null, createdBy: 'admin-1' }] }
      const answers = [pending, STATUS]
      fetchMock.mockImplementation(() => reply(200, { data: answers.shift() ?? STATUS }))
      renderCard()
      expect(await screen.findByText('New key bbbbbbbb waiting until every process holds it')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(5_000)
      await waitFor(() => expect(screen.queryByText('New key bbbbbbbb waiting until every process holds it')).toBeNull())
      const calls = fetchMock.mock.calls.length
      await vi.advanceTimersByTimeAsync(20_000)
      expect(fetchMock.mock.calls.length).toBe(calls)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the recovery key once, with copy and download, then forgets it', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? reply(201, { data: { recoveryKey: 'ABCD-EFGH-IJKL' } }) : reply(200, { data: STATUS }))
    renderCard()
    fireEvent.click(await screen.findByRole('button', { name: e.recoveryCreate }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('ABCD-EFGH-IJKL')).toBeTruthy()
    // roadmap#311 review M11: the file says which install and when.
    const link = within(dialog).getByRole('link', { name: e.recoveryDownload })
    expect(link.getAttribute('download')).toMatch(/^proxcenter-recovery-key-[\w.-]+-\d{4}-\d{2}-\d{2}\.txt$/)
    expect(decodeURIComponent(link.getAttribute('href') ?? '')).toContain(window.location.host)
    fireEvent.click(within(dialog).getByRole('button', { name: e.recoverySaved }))
    await waitFor(() => expect(screen.queryByText('ABCD-EFGH-IJKL')).toBeNull())
  })

  // roadmap#311 review I5: the keys wait for a recovery key before moving
  // under a KMS; the card says so.
  it('says the keys wait for a recovery key before moving under the KMS', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, provider: { kind: 'vault', ref: 'vault:transit/k' }, rewrapBlocked: 'recovery_key_required' } }))
    renderCard()
    expect(await screen.findByText(e.rewrapBlocked)).toBeTruthy()
  })

  // roadmap#311 review I9: a recovery key that leaked is replaced, after a
  // confirmation; the new one is shown once.
  it('says the keys wait for the Enterprise licence before moving under the KMS', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, provider: { kind: 'vault', ref: 'vault:transit/k' }, rewrapBlocked: 'license_required' } }))
    renderCard()
    expect(await screen.findByText(e.rewrapBlockedLicense)).toBeTruthy()
    expect(screen.queryByText(e.rewrapBlocked)).toBeNull()
  })

  // Keys that wait (recovery key, licence) are not moving: no spinner.
  it('shows no progress while the keys wait', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, provider: { kind: 'vault', ref: 'vault:transit/k' }, kekChange: { pending: 2 }, rewrapBlocked: 'license_required' } }))
    renderCard()
    expect(await screen.findByText(e.rewrapBlockedLicense)).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('replaces the recovery key after a confirmation', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? reply(201, { data: { recoveryKey: 'NEW1-NEW2' } }) : reply(200, { data: { ...STATUS, recoveryKey: true } }))
    renderCard()
    fireEvent.click(await screen.findByRole('button', { name: e.recoveryReplace }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(e.recoveryReplaceBody)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: e.recoveryReplaceConfirm }))
    expect(await screen.findByText('NEW1-NEW2')).toBeTruthy() // shown once, in the recovery key dialog
    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST')!
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ replace: true })
  })

  // Recovering is done on the key-unavailable page: when the keys are lost
  // this card cannot be reached (roadmap#311).
  it('offers no recovery here', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, recoveryKey: true } }))
    renderCard()
    expect(await screen.findByText(e.recoverySet)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Recover with the recovery key' })).toBeNull()
  })
})
