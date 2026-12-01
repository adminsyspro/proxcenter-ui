/**
 * The White Label form beyond the primary colour: the tenant it edits, every
 * field that goes into the saved payload, the save failures, the logo /
 * favicon uploads and removals, and the reset to the shipped branding.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, fireEvent } from '@/__tests__/setup/renderWithProviders'

const h = vi.hoisted(() => ({
  refresh: vi.fn(async () => {}),
  tenant: null as { id: string; name: string } | null,
}))

vi.mock('@/contexts/BrandingContext', () => ({
  useBranding: () => ({ branding: { primaryColor: '' }, loading: false, refresh: h.refresh }),
}))

vi.mock('@/contexts/TenantContext', () => ({
  useTenant: () => ({ currentTenant: h.tenant }),
}))

import WhiteLabelTab from './WhiteLabelTab'

interface FetchCall {
  url: string
  method: string
  body: BodyInit | null | undefined
}

type Handler = () => Response | Promise<Response>

const STORED = {
  enabled: true,
  appName: 'Acme Cloud',
  primaryColor: '',
  logoUrl: '',
  faviconUrl: '',
  loginLogoUrl: '',
  footerText: '',
  poweredByVisible: true,
}

let calls: FetchCall[] = []

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

function mockFetch(stored: Record<string, unknown> = STORED, handlers: Record<string, Handler> = {}) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const url = String(input)
      calls.push({ url, method, body: init?.body })
      const handler = handlers[`${method} ${url}`]
      if (handler) return handler()
      if (method === 'PUT') return json({ success: true })
      if (method === 'POST') return json({ imageUrl: '/uploads/new.png' })
      if (method === 'DELETE') return json({ success: true })
      return json(stored)
    }),
  )
}

const lastPut = (): Record<string, unknown> => {
  const put = calls.filter(c => c.method === 'PUT').at(-1)
  return JSON.parse(String(put?.body)) as Record<string, unknown>
}

const renderTab = async () => {
  renderWithProviders(<WhiteLabelTab />)
  await screen.findByLabelText('App Name')
}

const save = () => fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

const fileInputs = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))

const pngFile = (size = 10) => new File([new Uint8Array(size)], 'logo.png', { type: 'image/png' })

beforeEach(() => {
  h.refresh.mockClear()
  h.tenant = null
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('WhiteLabelTab: target and loading', () => {
  it('names the tenant being rebranded', async () => {
    h.tenant = { id: 't_acme', name: 'Acme' }
    mockFetch()
    await renderTab()

    expect(screen.getByText(/Customize the branding of the Acme tenant\./)).not.toBeNull()
  })

  it('keeps the empty form when the route answers an error', async () => {
    mockFetch({ error: 'Forbidden' })
    await renderTab()

    expect((screen.getByLabelText('App Name') as HTMLInputElement).value).toBe('')
    expect(screen.getByText(/Customize the application branding for your organization\./)).not.toBeNull()
  })

  it('still renders the form when the branding cannot be read', async () => {
    mockFetch(STORED, {
      'GET /api/v1/settings/branding': () => {
        throw new Error('network down')
      },
    })
    await renderTab()

    expect((screen.getByLabelText('App Name') as HTMLInputElement).value).toBe('')
  })
})

describe('WhiteLabelTab: saving', () => {
  it('sends every edited field and keeps only the filled highlights', async () => {
    mockFetch({
      ...STORED,
      loginHighlights: [
        { icon: 'ri-flashlight-line', text: 'Fast' },
        { icon: ' ', text: 'No icon' },
        { icon: 'ri-shield-line', text: '' },
      ],
    })
    await renderTab()

    const edits: Array<[string, string]> = [
      ['App Name', 'Globex'],
      ['Browser Tab Title', 'GLOBEX'],
      ['Footer Text', 'Globex Inc.'],
      ['Tagline', 'Clouds, managed.'],
      ['Docs URL', 'https://docs.globex.test'],
      ['Support URL', 'mailto:help@globex.test'],
      ['Changelog URL', 'https://globex.test/changelog'],
    ]
    for (const [label, value] of edits) fireEvent.change(screen.getByLabelText(label), { target: { value } })
    fireEvent.change(screen.getByTestId('color-picker-native'), { target: { value: '#112233' } })

    for (const name of [
      /powered by proxcenter/i,
      /github stars/i,
      /documentation \(header\)/i,
      /what's new/i,
      /subscription info/i,
      /hide version label/i,
    ]) {
      fireEvent.click(screen.getByRole('switch', { name }))
    }

    save()

    expect(await screen.findByText('Branding settings saved successfully')).not.toBeNull()
    const body = lastPut()
    expect(body.appName).toBe('Globex')
    expect(body.browserTitle).toBe('GLOBEX')
    expect(body.footerText).toBe('Globex Inc.')
    expect(body.loginTagline).toBe('Clouds, managed.')
    expect(body.docsUrl).toBe('https://docs.globex.test')
    expect(body.supportUrl).toBe('mailto:help@globex.test')
    expect(body.changelogUrl).toBe('https://globex.test/changelog')
    expect(body.primaryColor).toBe('#112233')
    expect(body.poweredByVisible).toBe(false)
    expect(body.showGithubStars).toBe(false)
    expect(body.showDocs).toBe(false)
    expect(body.showWhatsNew).toBe(false)
    expect(body.showSubscription).toBe(false)
    expect(body.hideVersion).toBe(true)
    expect(body.loginHighlights).toEqual([{ icon: 'ri-flashlight-line', text: 'Fast' }])
    expect(h.refresh).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /close/i }))
    await waitFor(() => expect(screen.queryByText('Branding settings saved successfully')).toBeNull())
  })

  it('sends no highlight when none was stored', async () => {
    mockFetch({ ...STORED, loginHighlights: null })
    await renderTab()

    save()

    await screen.findByText('Branding settings saved successfully')
    expect(lastPut().loginHighlights).toEqual([])
  })

  it('shows the error the route answers and keeps the branding as it was', async () => {
    mockFetch(STORED, { 'PUT /api/v1/settings/branding': () => json({ error: 'Name too long' }) })
    await renderTab()

    save()

    expect(await screen.findByText('Name too long')).not.toBeNull()
    expect(h.refresh).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /close/i }))
    await waitFor(() => expect(screen.queryByText('Name too long')).toBeNull())
  })

  it('shows an empty error for a failure that is not an Error', async () => {
    mockFetch(STORED, {
      'PUT /api/v1/settings/branding': () => {
        const notAnError: unknown = { message: 'boom' }
        throw notAnError
      },
    })
    await renderTab()

    save()

    await waitFor(() => expect(calls.some(c => c.method === 'PUT')).toBe(true))
    await waitFor(() => expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByText('Branding settings saved successfully')).toBeNull()
  })

  it('clears the colour override with its reset button', async () => {
    mockFetch({ ...STORED, primaryColor: '#abcdef' })
    await renderTab()

    fireEvent.click(screen.getByRole('button', { name: 'reset colour' }))
    expect((screen.getByLabelText('Hex Color') as HTMLInputElement).value).toBe('')
  })

  it('previews the default name when the app name is cleared', async () => {
    mockFetch()
    await renderTab()

    expect(screen.getByText('Powered by ProxCenter')).not.toBeNull()
    fireEvent.change(screen.getByLabelText('App Name'), { target: { value: '' } })

    expect(screen.queryByText('Powered by ProxCenter')).toBeNull()
    expect(screen.getAllByText('ProxCenter').length).toBeGreaterThan(0)
  })

  it('puts the shipped branding back on reset', async () => {
    mockFetch({ ...STORED, logoUrl: '/uploads/logo.png', footerText: 'Acme Inc.' })
    await renderTab()

    fireEvent.click(screen.getByRole('button', { name: /reset to default/i }))

    expect((screen.getByLabelText('App Name') as HTMLInputElement).value).toBe('ProxCenter')
    expect((screen.getByLabelText('Footer Text') as HTMLInputElement).value).toBe('')
    expect(screen.queryByAltText('Logo')).toBeNull()
    expect((screen.getAllByRole('switch')[0] as HTMLInputElement).checked).toBe(false)
  })

  it('turns the white label on from its master switch', async () => {
    mockFetch({ ...STORED, enabled: false })
    await renderTab()

    const master = screen.getAllByRole('switch')[0] as HTMLInputElement
    expect(master.checked).toBe(false)
    fireEvent.click(master)
    save()

    await screen.findByText('Branding settings saved successfully')
    expect(lastPut().enabled).toBe(true)
  })
})

describe('WhiteLabelTab: images', () => {
  it('uploads each image and shows it', async () => {
    mockFetch()
    await renderTab()

    const [logo, loginLogo, favicon] = fileInputs()
    const clicks = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    for (const button of screen.getAllByRole('button', { name: /upload/i })) fireEvent.click(button)
    expect(clicks).toHaveBeenCalledTimes(3)
    clicks.mockRestore()

    fireEvent.change(logo, { target: { files: [pngFile()] } })
    expect(await screen.findByAltText('Logo')).not.toBeNull()
    fireEvent.change(loginLogo, { target: { files: [pngFile()] } })
    expect(await screen.findByAltText('Login Logo')).not.toBeNull()
    fireEvent.change(favicon, { target: { files: [pngFile()] } })
    expect(await screen.findByAltText('Favicon')).not.toBeNull()

    const posts = calls.filter(c => c.method === 'POST')
    expect(posts.map(c => (c.body as FormData).get('type'))).toEqual(['logo', 'loginLogo', 'favicon'])
  })

  it('refuses a file over 5 MB without sending it', async () => {
    mockFetch()
    await renderTab()

    fireEvent.change(fileInputs()[0], { target: { files: [pngFile(5 * 1024 * 1024 + 1)] } })

    expect(await screen.findByText('File too large (max 5MB)')).not.toBeNull()
    expect(calls.some(c => c.method === 'POST')).toBe(false)
  })

  it('does nothing when the file picker is closed empty', async () => {
    mockFetch()
    await renderTab()

    fireEvent.change(fileInputs()[0], { target: { files: [] } })

    expect(calls.some(c => c.method === 'POST')).toBe(false)
  })

  it('shows the reason of a refused upload', async () => {
    mockFetch(STORED, { 'POST /api/v1/settings/branding/logo': () => json({ error: 'Unsupported type' }) })
    await renderTab()

    fireEvent.change(fileInputs()[2], { target: { files: [pngFile()] } })

    expect(await screen.findByText('Unsupported type')).not.toBeNull()
    expect(screen.queryByAltText('Favicon')).toBeNull()
  })

  it('removes each stored image', async () => {
    mockFetch({ ...STORED, logoUrl: '/l.png', loginLogoUrl: '/ll.png', faviconUrl: '/f.png' })
    await renderTab()

    expect(screen.getByAltText('Logo')).not.toBeNull()
    const removeButtons = () => Array.from(document.querySelectorAll('i.ri-delete-bin-line')).map(i => i.closest('button') as HTMLButtonElement)
    expect(removeButtons()).toHaveLength(3)

    fireEvent.click(removeButtons()[0])
    await waitFor(() => expect(screen.queryByAltText('Logo')).toBeNull())
    fireEvent.click(removeButtons()[0])
    await waitFor(() => expect(screen.queryByAltText('Login Logo')).toBeNull())
    fireEvent.click(removeButtons()[0])
    await waitFor(() => expect(screen.queryByAltText('Favicon')).toBeNull())

    const deletes = calls.filter(c => c.method === 'DELETE').map(c => JSON.parse(String(c.body)) as { type: string })
    expect(deletes.map(d => d.type)).toEqual(['logo', 'loginLogo', 'favicon'])
  })

  it('keeps the image and shows why when the removal fails', async () => {
    mockFetch({ ...STORED, logoUrl: '/l.png' }, {
      'DELETE /api/v1/settings/branding/logo': () => {
        throw new Error('Removal failed')
      },
    })
    await renderTab()

    fireEvent.click(document.querySelector('i.ri-delete-bin-line')?.closest('button') as HTMLButtonElement)

    expect(await screen.findByText('Removal failed')).not.toBeNull()
    expect(screen.getByAltText('Logo')).not.toBeNull()
  })
})
