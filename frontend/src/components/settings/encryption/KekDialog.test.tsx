import { existsSync } from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import en from '@/messages/en.json'

const licence = vi.hoisted(() => ({ kms: true }))
vi.mock('@/contexts/LicenseContext', () => ({
  useLicense: () => ({ hasFeature: (id: string) => id === 'key_management' && licence.kms }),
}))

import EncryptionCard from './EncryptionCard'
import KekDialog, { type KekForm } from './KekDialog'

const k = en.settings.encryption.kek
const e = en.settings.encryption

const fetchMock = vi.fn()

function reply(status: number, body: unknown) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
}

function renderDialog(props: Partial<{ form: KekForm | null; recoveryKey: boolean }> = {}) {
  const handlers = { onClose: vi.fn(), onCreateRecovery: vi.fn(), onSaved: vi.fn() }
  render(
    <NextIntlClientProvider locale='en' messages={en as Record<string, unknown>}>
      <KekDialog open form={props.form ?? null} recoveryKey={props.recoveryKey ?? true} {...handlers} />
    </NextIntlClientProvider>,
  )
  return handlers
}

function choose(kind: string) {
  fireEvent.mouseDown(screen.getByRole('combobox'))
  fireEvent.click(within(screen.getByRole('listbox')).getByText(kind))
}

/** The field whose label starts with this text (a required one ends with an asterisk). */
function byLabel(label: string): HTMLElement {
  const el = [...document.querySelectorAll('label')].find(l => (l.textContent ?? '').startsWith(label))
  const input = el?.htmlFor ? document.getElementById(el.htmlFor) : null
  if (!input) throw new Error(`no field labelled ${label}`)
  return input
}

function type(label: string, value: string) {
  fireEvent.change(byLabel(label), { target: { value } })
}

const saveButton = () => screen.getByRole('button', { name: k.save })

beforeEach(() => {
  licence.kms = true
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('KekDialog', () => {
  it('sends the settings of the chosen KMS, the credential as a password field, once every required field is filled', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ref: 'ovh:o/k', changed: true } }))
    const { onSaved } = renderDialog()
    choose(k.kinds.ovh)
    expect(saveButton().hasAttribute('disabled')).toBe(true)
    type(k.fields.ovhEndpoint, 'https://eu-west-rbx.okms.ovh.net')
    type(k.fields.ovhOkmsId, 'o')
    type(k.fields.ovhKeyId, 'k')
    expect(byLabel(k.fields.ovhToken).getAttribute('type')).toBe('password')
    type(k.fields.ovhToken, 'pat-1')
    fireEvent.click(saveButton())
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(true))
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/v1/settings/encryption/kek')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ kind: 'ovh', settings: {
      PROXCENTER_KEK_OVH_ENDPOINT: 'https://eu-west-rbx.okms.ovh.net', PROXCENTER_KEK_OVH_OKMS_ID: 'o', PROXCENTER_KEK_OVH_KEY_ID: 'k', PROXCENTER_KEK_OVH_TOKEN: 'pat-1',
    } })
  })

  it('fills the stored settings and keeps the stored credential when its field stays empty', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ref: 'ovh:o/k', changed: false } }))
    renderDialog({ form: { kind: 'ovh', fields: { PROXCENTER_KEK_OVH_ENDPOINT: 'https://x', PROXCENTER_KEK_OVH_OKMS_ID: 'o', PROXCENTER_KEK_OVH_KEY_ID: 'k' }, secretsSet: ['PROXCENTER_KEK_OVH_TOKEN'] } })
    const token = byLabel(k.fields.ovhToken)
    expect(token.getAttribute('placeholder')).toBe(k.keptSecret)
    expect(saveButton().hasAttribute('disabled')).toBe(false)
    fireEvent.click(saveButton())
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).settings.PROXCENTER_KEK_OVH_TOKEN).toBe('')
  })

  it('asks for a recovery key before a KMS, and offers to create it', () => {
    const { onCreateRecovery } = renderDialog({ recoveryKey: false })
    choose(k.kinds.scaleway)
    expect(screen.getByText(k.recoveryFirst)).toBeTruthy()
    expect(saveButton().hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: k.createRecovery }))
    expect(onCreateRecovery).toHaveBeenCalled()
  })

  it('offers no external KMS without the licence, and says what stays available', () => {
    licence.kms = false
    renderDialog()
    expect(screen.getByText(k.kmsEnterprise)).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByRole('combobox'))
    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    const locked = options.filter(o => o.getAttribute('aria-disabled') === 'true')
    expect(locked.map(o => o.textContent)).toEqual([`${k.kinds.vault}Enterprise`, `${k.kinds.ovh}Enterprise`, `${k.kinds.scaleway}Enterprise`])
    expect(options.find(o => o.textContent === k.kinds.config)?.getAttribute('aria-disabled')).not.toBe('true')
  })

  it('keeps the KMS in place open without the licence, so its credential can be replaced', () => {
    licence.kms = false
    renderDialog({ form: { kind: 'ovh', fields: {}, secretsSet: [] } })
    fireEvent.mouseDown(screen.getByRole('combobox'))
    const ovh = within(screen.getByRole('listbox')).getAllByRole('option').find(o => o.textContent === k.kinds.ovh)
    expect(ovh?.getAttribute('aria-disabled')).not.toBe('true')
  })

  it('shows every KMS and no licence note with the licence', () => {
    renderDialog()
    expect(screen.queryByText(k.kmsEnterprise)).toBeNull()
    fireEvent.mouseDown(screen.getByRole('combobox'))
    expect(within(screen.getByRole('listbox')).getAllByRole('option').filter(o => o.getAttribute('aria-disabled') === 'true')).toHaveLength(0)
  })

  it('shows the logo of each provider in the list, and that of the chosen one in the field', () => {
    renderDialog()
    fireEvent.mouseDown(screen.getByRole('combobox'))
    const logoOf = (label: string) => within(screen.getByRole('listbox')).getByText(label).closest('li')?.querySelector('img, i')
    for (const kind of ['vault', 'ovh', 'scaleway'] as const) {
      const src = logoOf(k.kinds[kind])?.getAttribute('src')
      expect(src).toBe(`/images/kms/${kind}.svg`)
      expect(existsSync(`public${src}`)).toBe(true)
    }
    expect(logoOf(k.kinds.config)?.className).toBe('ri-key-2-line')
    fireEvent.click(within(screen.getByRole('listbox')).getByText(k.kinds.ovh))
    expect(screen.getByRole('combobox').querySelector('img')?.getAttribute('src')).toBe('/images/kms/ovh.svg')
  })

  it('goes back to the installation configuration without any field', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ref: 'appsecret:v1', changed: true } }))
    renderDialog({ recoveryKey: false, form: { kind: 'vault', fields: {}, secretsSet: [] } })
    choose(k.kinds.config)
    expect(screen.getByText(k.configBody)).toBeTruthy()
    fireEvent.click(saveButton())
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ kind: 'config' })
  })

  it.each([
    [{ error: 'kek_test_failed', detail: 'ovh kms: HTTP 401' }, k.errors.kek_test_failed.replace('{detail}', 'ovh kms: HTTP 401')],
    [{ error: 'invalid_settings', detail: 'PROXCENTER_KEK_OVH_KEY_ID is required' }, k.errors.invalid_settings.replace('{detail}', k.fieldRequired.replace('{label}', k.fields.ovhKeyId))],
    [{ error: 'kek_change_in_progress' }, k.errors.kek_change_in_progress],
    [{ error: 'something else' }, k.errors.generic],
  ])('says why the server refused (%j)', async (body, text) => {
    fetchMock.mockImplementation(() => reply(400, body))
    const { onSaved } = renderDialog({ form: { kind: 'ovh', fields: { PROXCENTER_KEK_OVH_ENDPOINT: 'https://x', PROXCENTER_KEK_OVH_OKMS_ID: 'o', PROXCENTER_KEK_OVH_KEY_ID: 'k' }, secretsSet: ['PROXCENTER_KEK_OVH_TOKEN'] } })
    fireEvent.click(saveButton())
    expect(await screen.findByText(text)).toBeTruthy()
    expect(onSaved).not.toHaveBeenCalled()
  })
})

describe('EncryptionCard and the key-encrypting key', () => {
  const STATUS = {
    provider: { kind: 'ovh', ref: 'ovh:o/k', source: 'settings' },
    kekForm: { kind: 'ovh', fields: { PROXCENTER_KEK_OVH_KEY_ID: 'k' }, secretsSet: ['PROXCENTER_KEK_OVH_TOKEN'] },
    kekChange: null,
    activeKid: 'a', keys: [{ kid: 'a', state: 'active', createdAt: '2027-01-02T10:00:00.000Z', activatedAt: null, createdBy: null }],
    remaining: {}, holders: [], recoveryKey: true, rewrapBlocked: null,
  }

  function renderCard() {
    render(
      <NextIntlClientProvider locale='en' messages={en as Record<string, unknown>}>
        <EncryptionCard />
      </NextIntlClientProvider>,
    )
  }

  it('says where the key-encrypting key is set and opens its dialog from the pencil', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: STATUS }))
    renderCard()
    expect(await screen.findByText(e.sourceSettings)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: e.kekChange }))
    expect(await screen.findByRole('dialog', { name: k.title })).toBeTruthy()
    expect((byLabel(k.fields.ovhKeyId) as HTMLInputElement).value).toBe('k')
  })

  it('comes back from the recovery key it asked for with what was typed', async () => {
    fetchMock.mockImplementation((url: string) => url.endsWith('/recovery-key')
      ? reply(201, { data: { recoveryKey: 'ABCD-EFGH' } })
      : reply(200, { data: { ...STATUS, provider: { kind: 'appsecret', ref: 'appsecret:v1', source: 'config' }, kekForm: null, recoveryKey: false } }))
    renderCard()
    fireEvent.click(await screen.findByRole('button', { name: e.kekChange }))
    choose(k.kinds.ovh)
    type(k.fields.ovhOkmsId, 'typed-okms')
    fireEvent.click(screen.getByRole('button', { name: k.createRecovery }))
    expect(await screen.findByText('ABCD-EFGH')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: e.recoverySaved }))
    expect(await screen.findByRole('dialog', { name: k.title })).toBeTruthy()
    expect((byLabel(k.fields.ovhOkmsId) as HTMLInputElement).value).toBe('typed-okms')
  })

  it('follows the keys moving to a new key-encrypting key, and allows no other change meanwhile', async () => {
    fetchMock.mockImplementation(() => reply(200, { data: { ...STATUS, provider: { ...STATUS.provider, source: 'config' }, kekChange: { pending: 2 } } }))
    renderCard()
    expect(await screen.findByText('2 keys to move under the new key-encrypting key')).toBeTruthy()
    expect(screen.getByText(e.sourceConfig)).toBeTruthy()
    expect(screen.getByRole('button', { name: e.kekChange }).hasAttribute('disabled')).toBe(true)
  })
})
