import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import en from '@/messages/en.json'

import KeyUnavailablePage from './page'

const k = en.keyUnavailable
const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderPage() {
  render(
    <NextIntlClientProvider locale='en' messages={en as Record<string, unknown>}>
      <KeyUnavailablePage />
    </NextIntlClientProvider>,
  )
}

const reply = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

function submit(key: string) {
  fireEvent.click(screen.getByRole('button', { name: k.recover }))
  fireEvent.change(screen.getByLabelText(k.recoverField), { target: { value: key } })
  fireEvent.click(screen.getByRole('button', { name: k.recoverConfirm }))
}

describe('key unavailable page', () => {
  it('says the stored credentials cannot be opened and what the administrator does', () => {
    renderPage()
    expect(screen.getByRole('heading', { name: k.title })).toBeTruthy()
    expect(screen.getByText(k.body)).toBeTruthy()
  })

  it('tries the home page again', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: k.retry }))
    expect(assign).toHaveBeenCalledWith('/home')
  })

  // Settings cannot load without the keys: the recovery is entered here.
  it('recovers the keys with the recovery key', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { moved: 2, available: true } }))
    renderPage()
    submit(' ABCD-EFGH ')
    expect(await screen.findByText(k.recovered)).toBeTruthy()
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/v1/settings/encryption/recover')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ recoveryKey: 'ABCD-EFGH' })
  })

  // Found in the lab test of roadmap#311: after the recovery the page kept its
  // "unavailable" heading and its retry button, and the browser then met the
  // stored certificate again without a word.
  it('says the keys are back and opens ProxCenter, once recovered', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    fetchMock.mockImplementation(() => reply(200, { data: { moved: 2, available: true } }))
    renderPage()
    submit('ABCD-EFGH')
    expect(await screen.findByRole('heading', { name: k.recoveredTitle })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: k.title })).toBeNull()
    expect(screen.queryByText(k.body)).toBeNull()
    expect(screen.queryByRole('button', { name: k.retry })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: k.open }))
    expect(assign).toHaveBeenCalledWith('/home')
  })

  it('says when the KMS set from the settings was put aside, the keys back under the installation configuration', async () => {
    vi.stubGlobal('location', { ...window.location, assign: vi.fn() })
    fetchMock.mockImplementation(() => reply(200, { data: { moved: 2, available: true, kekReset: true } }))
    renderPage()
    submit('ABCD-EFGH')
    expect(await screen.findByText(k.kekReset)).toBeTruthy()
  })

  // Found in the lab test of roadmap#311: nothing happened until a reload.
  it('opens ProxCenter by itself a few seconds after the recovery', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    fetchMock.mockImplementation(() => reply(200, { data: { moved: 2, available: true } }))
    renderPage()
    submit('ABCD-EFGH')
    await screen.findByRole('heading', { name: k.recoveredTitle })
    expect(assign).not.toHaveBeenCalled()
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/home'), { timeout: 6_000 })
  }, 10_000)

  // Found at the lab: on a node address of an HA install, /home goes to the
  // VIP, which comes back only with the orchestrators (up to a minute): opened
  // after 4 s, the browser met an address nothing answered.
  it('waits for the VIP of the cluster before opening ProxCenter', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    let probes = 0
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/login') {
        expect(init?.redirect).toBe('manual')
        probes++
        // This server redirects to the VIP once something answers there.
        return Promise.resolve(probes < 2 ? new Response('', { status: 200 }) : { type: 'opaqueredirect', status: 0, ok: false } as Response)
      }
      return reply(200, { data: { moved: 2, available: true, opensOnVip: true } })
    })
    renderPage()
    submit('ABCD-EFGH')
    await screen.findByRole('heading', { name: k.recoveredTitle })
    expect(screen.getByText(k.opening)).toBeTruthy()
    await waitFor(() => expect(probes).toBe(1), { timeout: 4_000 })
    expect(assign).not.toHaveBeenCalled()
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/home'), { timeout: 6_000 })
    expect(probes).toBe(2)
  }, 15_000)

  it.each([401, 403])('asks a super administrator to sign in first (%i)', async status => {
    fetchMock.mockImplementation(() => reply(status, { error: 'Not authenticated' }))
    renderPage()
    submit('ABCD')
    expect(await screen.findByText(k.signIn)).toBeTruthy()
    expect(screen.getByRole('link', { name: k.signInLink }).getAttribute('href')).toBe('/login?callbackUrl=%2Fkey-unavailable')
  })

  // roadmap#311 review M6: the keys moved, but this server still cannot
  // load them (its key-encrypting key settings): it says so.
  it('says when this server still cannot load the keys after the recovery', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { moved: 2, available: false } }))
    renderPage()
    submit('ABCD')
    expect(await screen.findByText(k.recoveredPending)).toBeTruthy()
  })

  it('says when there were too many tries', async () => {
    fetchMock.mockImplementation(() => reply(429, { error: 'too_many_attempts' }))
    renderPage()
    submit('ABCD')
    expect(await screen.findByText(k.tooMany)).toBeTruthy()
  })

  it('says when the recovery key opens nothing', async () => {
    fetchMock.mockImplementation(() => reply(400, { error: 'invalid_recovery_key' }))
    renderPage()
    submit('WRONG')
    expect(await screen.findByText(k.invalid)).toBeTruthy()
  })

  it('says when the recovery failed otherwise', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')))
    renderPage()
    submit('ABCD')
    await waitFor(() => expect(screen.getByText(k.failed)).toBeTruthy())
  })
})
