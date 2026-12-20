/**
 * Issue #1596: the secure notes panel of the Notes tab. Real WebCrypto, so
 * what the panel sends is checked against what the passphrase decrypts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, waitFor } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { downloadJson } from '@/lib/export/download'
import { changePassphrase, deriveSecureKey, openSecureNote, sealSecureNote, type KeyChange, type SecureKey } from '@/lib/secureNotes/crypto'
import { forgetKeys, rememberKey } from '@/lib/secureNotes/session'

import SecureNotesPanel from './SecureNotesPanel'

vi.mock('@/lib/export/download', () => ({ downloadJson: vi.fn() }))

const VM_KEY = 'conn-1:qemu:pve1:100'
const PASS = 'legal hold team 2026'
const OLD_PASS = 'previous passphrase 2025'
const SALT = 'c2FsdHNhbHRzYWx0c2FsdA'
const OLD_SALT = 'b2xkc2FsdG9sZHNhbHRvbA'
const IT = 100_000

const NEW_PASS = 'rotated passphrase 2027'

let tenantKey: SecureKey
let oldKey: SecureKey
/** OLD_PASS replaced by PASS: the tenant key after a change, with the earlier key wrapped. */
let changed: KeyChange

beforeAll(async () => {
  tenantKey = await deriveSecureKey(PASS, SALT, IT)
  oldKey = await deriveSecureKey(OLD_PASS, OLD_SALT, IT)
  changed = await changePassphrase(oldKey, [], OLD_PASS, PASS, IT)
})

/** The key info of a tenant whose passphrase went from OLD_PASS to PASS. */
const changedKeyInfo = (extra: object = {}) => ({
  configured: true, salt: changed.key.salt, iterations: IT, proofHash: changed.key.proofHash,
  previousKeys: changed.previousKeys, canReset: false, ...extra,
})

type Call = { url: string; method: string; body: any }
let calls: Call[]
let keyInfo: any
let putResponse: { status: number; body: any }
let keyPutStatus: number

beforeEach(() => {
  forgetKeys()
  calls = []
  keyInfo = { configured: true, salt: SALT, iterations: IT, proofHash: tenantKey.proofHash, canReset: false }
  putResponse = { status: 200, body: { data: { success: true } } }
  keyPutStatus = 200
  vi.mocked(downloadJson).mockClear()
  vi.spyOn(global, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ url, method, body })
    const json = (status: number, payload: unknown) => ({ ok: status < 400, status, json: async () => payload }) as Response
    if (url === '/api/v1/secure-notes/key') {
      if (method === 'GET') return json(200, { data: keyInfo })
      if (method === 'POST') {
        keyInfo = { configured: true, ...body, canReset: false }
        return json(201, { data: { configured: true } })
      }
      if (method === 'PUT') {
        if (keyPutStatus !== 200) return json(keyPutStatus, { error: 'key_changed' })
        const { proofSecret: _proof, ...stored } = body
        keyInfo = { configured: true, ...stored, canReset: keyInfo.canReset }
        return json(200, { data: { configured: true } })
      }
      if (method === 'DELETE') return json(200, { data: { configured: false } })
    }
    if (url === `/api/v1/guests/${encodeURIComponent(VM_KEY)}/notes` && method === 'PUT') return json(putResponse.status, putResponse.body)
    return json(404, { error: 'unexpected' })
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const panel = (secret: string | null, extra: Partial<{ canEdit: boolean; onSaved: () => void }> = {}) =>
  renderWithProviders(<SecureNotesPanel vmKey={VM_KEY} secret={secret} canEdit={extra.canEdit ?? true} onSaved={extra.onSaved ?? vi.fn()} />)

async function unlockWith(passphrase: string, button = 'Unlock') {
  fireEvent.change(await screen.findByLabelText('Passphrase'), { target: { value: passphrase } })
  fireEvent.click(screen.getByRole('button', { name: button }))
}

const sentPassphrase = () => calls.some(c => JSON.stringify(c.body ?? '').includes(PASS))

async function openMenu(item: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'Passphrase options' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${item}`) }))
}

const OTHER_KEY = 'The current passphrase does not open this note: it was written before a reset, or by another team. Enter the passphrase it was written with.'
const KEY_CHANGED = 'The passphrase was changed. Unlock with the new one.'

describe('SecureNotesPanel', () => {
  it('offers to set up a tenant without a passphrase, and never sends the passphrase', async () => {
    keyInfo = { configured: false, canReset: false }
    panel(null)
    expect(await screen.findByText('Secure notes are not set up for this tenant yet.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Set up' }))

    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: 'short' } })
    fireEvent.change(screen.getByLabelText('Confirm the passphrase'), { target: { value: 'short' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set the passphrase' }))
    expect(await screen.findByText('At least 12 characters.')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: PASS } })
    fireEvent.change(screen.getByLabelText('Confirm the passphrase'), { target: { value: `${PASS}!` } })
    fireEvent.click(screen.getByRole('button', { name: 'Set the passphrase' }))
    expect(await screen.findByText('The two passphrases differ.')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Confirm the passphrase'), { target: { value: PASS } })
    fireEvent.click(screen.getByRole('button', { name: 'Set the passphrase' }))

    expect(await screen.findByText('No secure notes for this VM.', {}, { timeout: 5000 })).toBeInTheDocument()
    const post = calls.find(c => c.method === 'POST')!
    expect(Object.keys(post.body).sort()).toEqual(['iterations', 'proofHash', 'salt'])
    expect(post.body.iterations).toBe(210_000)
    expect(sentPassphrase()).toBe(false)
  })

  it('asks for the passphrase, refuses a wrong one, then shows the decrypted Markdown', async () => {
    const block = await sealSecureNote('# Case 2026-118\n\nShared account: legal-admin', tenantKey)
    panel(block)
    expect(await screen.findByLabelText('Passphrase')).toBeInTheDocument()
    expect(screen.queryByText(/Locked\./)).not.toBeInTheDocument()

    await unlockWith('not the right passphrase')
    expect(await screen.findByText('Wrong passphrase.', {}, { timeout: 5000 })).toBeInTheDocument()

    await unlockWith(PASS)
    expect(await screen.findByRole('heading', { name: 'Case 2026-118' }, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByText(/Shared account: legal-admin/)).toBeInTheDocument()
    expect(sentPassphrase()).toBe(false)
  })

  it('explains how secure notes work in a tooltip on the title', async () => {
    keyInfo = { configured: false, canReset: false }
    panel(null)
    const info = await screen.findByLabelText(/encrypted in your browser/)
    fireEvent.mouseOver(info)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/never receives the passphrase/)
  })

  it('opens directly once the key was unlocked in this tab', async () => {
    rememberKey(tenantKey)
    panel(await sealSecureNote('already unlocked', tenantKey))
    expect(await screen.findByText('already unlocked')).toBeInTheDocument()
    expect(screen.queryByLabelText('Passphrase')).not.toBeInTheDocument()
  })

  it('locks again on Lock', async () => {
    rememberKey(tenantKey)
    panel(await sealSecureNote('visible', tenantKey))
    await screen.findByText('visible')
    fireEvent.click(screen.getByRole('button', { name: 'Lock' }))
    expect(await screen.findByLabelText('Passphrase')).toBeInTheDocument()
    expect(screen.queryByText('visible')).not.toBeInTheDocument()
  })

  it('saves an edit as a new block only, which the passphrase decrypts, and reloads the notes', async () => {
    rememberKey(tenantKey)
    const onSaved = vi.fn()
    panel(await sealSecureNote('old text', tenantKey), { onSaved })
    await screen.findByText('old text')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByPlaceholderText('Text or Markdown. Kept encrypted in the VM notes on Proxmox.'), { target: { value: 'new | table' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    const put = calls.find(c => c.method === 'PUT')!
    expect(Object.keys(put.body)).toEqual(['secret'])
    expect(await openSecureNote(put.body.secret, tenantKey)).toBe('new | table')
  })

  it('removes the block when the secure notes are emptied', async () => {
    rememberKey(tenantKey)
    const onSaved = vi.fn()
    panel(await sealSecureNote('to remove', tenantKey), { onSaved })
    await screen.findByText('to remove')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByPlaceholderText('Text or Markdown. Kept encrypted in the VM notes on Proxmox.'), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(calls.find(c => c.method === 'PUT')!.body).toEqual({ secret: null })
  })

  it('says why a save is refused when the notes would exceed what Proxmox allows', async () => {
    rememberKey(tenantKey)
    putResponse = { status: 400, body: { error: 'too_long', max: 8192, length: 9000 } }
    panel(null)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByPlaceholderText('Text or Markdown. Kept encrypted in the VM notes on Proxmox.'), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('The notes and the secure notes together exceed the 8192 characters Proxmox allows per VM.')).toBeInTheDocument()
  })

  it('reloads the notes when another edit happened meanwhile', async () => {
    rememberKey(tenantKey)
    putResponse = { status: 409, body: { error: 'conflict' } }
    const onSaved = vi.fn()
    panel(null, { onSaved })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByPlaceholderText('Text or Markdown. Kept encrypted in the VM notes on Proxmox.'), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('The notes changed in the meantime. They were reloaded: try again.')).toBeInTheDocument()
    expect(onSaved).toHaveBeenCalled()
  })

  it('opens a note the current passphrase cannot open with its own, and says saving moves it to the current one', async () => {
    rememberKey(tenantKey)
    panel(await sealSecureNote('from before the reset', oldKey))
    expect(await screen.findByText(OTHER_KEY)).toBeInTheDocument()

    await unlockWith(PASS, 'Open with its passphrase')
    expect(await screen.findByText('This is not the passphrase this note was written with.', {}, { timeout: 5000 })).toBeInTheDocument()

    await unlockWith(OLD_PASS, 'Open with its passphrase')
    expect(await screen.findByText('from before the reset', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByText('Saving encrypts it again with the current passphrase.')).toBeInTheDocument()
  })

  it('still offers to set up a tenant without a passphrase when the guest holds a block from elsewhere', async () => {
    keyInfo = { configured: false, canReset: false }
    panel(await sealSecureNote('from another tenant', oldKey))
    expect(await screen.findByText(OTHER_KEY)).toBeInTheDocument()
    expect(screen.getByText('Secure notes are not set up for this tenant yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Set up' })).toBeInTheDocument()
  })

  it('says so when a block was altered', async () => {
    rememberKey(tenantKey)
    const block = await sealSecureNote('original', tenantKey)
    const altered = block.replace(/:([A-Za-z0-9_-])([A-Za-z0-9_-]+) -->$/, (_m, c, rest) => `:${c === 'A' ? 'B' : 'A'}${rest} -->`)
    panel(altered)
    expect(await screen.findByText('This secure note cannot be read: it was altered or damaged.')).toBeInTheDocument()
  })

  it('renders no image and no inline style from a decrypted note', async () => {
    rememberKey(tenantKey)
    const { container } = panel(await sealSecureNote('see <img src="https://attacker.example/x.png"> and <span style="background:url(https://attacker.example/y)">this</span>', tenantKey))
    await screen.findByText(/this/)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[style*="attacker"]')).toBeNull()
  })

  it('hides editing from a user who cannot change the VM config', async () => {
    rememberKey(tenantKey)
    panel(await sealSecureNote('read only', tenantKey), { canEdit: false })
    await screen.findByText('read only')
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
  })

  it('lets an admin reset a lost passphrase after a confirmation that says what is lost', async () => {
    keyInfo = { ...keyInfo, canReset: true }
    rememberKey(tenantKey)
    panel(null)
    await openMenu('Reset \\(passphrase lost\\)')
    expect(screen.getByText('Reset the secure notes passphrase?')).toBeInTheDocument()
    expect(screen.getByText('The notes already written stay encrypted with the lost passphrase: the new one will not open them.')).toBeInTheDocument()
    expect(screen.getByText('If you know the current passphrase, change it instead: every note stays readable.')).toBeInTheDocument()
    keyInfo = { configured: false, canReset: true }
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(await screen.findByText('Secure notes are not set up for this tenant yet.')).toBeInTheDocument()
    expect(calls.some(c => c.method === 'DELETE')).toBe(true)
  })

  it('opens a note written under an earlier passphrase with the current one', async () => {
    keyInfo = changedKeyInfo()
    panel(await sealSecureNote('from before the change', oldKey))

    await unlockWith(PASS)
    expect(await screen.findByText('from before the change', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByText('Saving encrypts it again with the current passphrase.')).toBeInTheDocument()
    expect(screen.queryByText(OTHER_KEY)).not.toBeInTheDocument()
  })

  it('saves a note opened through an earlier key under the current key', async () => {
    keyInfo = changedKeyInfo()
    panel(await sealSecureNote('from before the change', oldKey))
    await unlockWith(PASS)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }, { timeout: 5000 }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(calls.some(c => c.method === 'PUT')).toBe(true))
    const sent = calls.find(c => c.method === 'PUT')!.body.secret
    expect(await openSecureNote(sent, changed.key)).toBe('from before the change')
  })

  it('changes the passphrase from the menu: one request, no passphrase in it, and the note stays open', async () => {
    keyInfo = { ...keyInfo, canReset: true }
    rememberKey(tenantKey)
    panel(await sealSecureNote('survives the change', tenantKey))
    await openMenu('Change the passphrase')
    expect(screen.getByText('Every note stays readable with the new passphrase, and none is rewritten.')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Current passphrase'), { target: { value: 'not the current one' } })
    fireEvent.change(screen.getByLabelText('New passphrase'), { target: { value: NEW_PASS } })
    fireEvent.change(screen.getByLabelText('Confirm the passphrase'), { target: { value: NEW_PASS } })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(await screen.findByText('Wrong passphrase.', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(calls.some(c => c.method === 'PUT')).toBe(false)

    fireEvent.change(screen.getByLabelText('Current passphrase'), { target: { value: PASS } })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    await waitFor(() => expect(screen.queryByLabelText('Current passphrase')).not.toBeInTheDocument(), { timeout: 5000 })

    const puts = calls.filter(c => c.method === 'PUT')
    expect(puts.map(c => c.url)).toEqual(['/api/v1/secure-notes/key'])
    const body = puts[0].body
    expect(Object.keys(body).sort()).toEqual(['iterations', 'previousKeys', 'proofHash', 'proofSecret', 'salt'])
    expect(body.previousKeys.map((k: any) => k.fingerprint)).toEqual([tenantKey.fingerprint])
    expect(body.iterations).toBe(210_000)
    expect((await deriveSecureKey(NEW_PASS, body.salt, body.iterations)).proofHash).toBe(body.proofHash)
    expect(JSON.stringify(calls)).not.toContain(PASS)
    expect(JSON.stringify(calls)).not.toContain(NEW_PASS)

    // Still unlocked, and the note written under the replaced passphrase still reads.
    expect(await screen.findByText('survives the change')).toBeInTheDocument()
    expect(screen.getByText('Saving encrypts it again with the current passphrase.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
  })

  it('refuses a new passphrase that is too short or mistyped, before deriving anything', async () => {
    keyInfo = { ...keyInfo, canReset: true }
    rememberKey(tenantKey)
    panel(null)
    await openMenu('Change the passphrase')
    fireEvent.change(screen.getByLabelText('Current passphrase'), { target: { value: PASS } })
    fireEvent.change(screen.getByLabelText('New passphrase'), { target: { value: 'short' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(await screen.findByText('At least 12 characters.')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('New passphrase'), { target: { value: NEW_PASS } })
    fireEvent.change(screen.getByLabelText('Confirm the passphrase'), { target: { value: `${NEW_PASS}!` } })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(await screen.findByText('The two passphrases differ.')).toBeInTheDocument()
    expect(calls.some(c => c.method === 'PUT')).toBe(false)
  })

  it('says so when someone else changed the passphrase during the change', async () => {
    keyInfo = { ...keyInfo, canReset: true }
    keyPutStatus = 409
    rememberKey(tenantKey)
    panel(null)
    await openMenu('Change the passphrase')
    fireEvent.change(screen.getByLabelText('Current passphrase'), { target: { value: PASS } })
    fireEvent.change(screen.getByLabelText('New passphrase'), { target: { value: NEW_PASS } })
    fireEvent.change(screen.getByLabelText('Confirm the passphrase'), { target: { value: NEW_PASS } })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(await screen.findByText(KEY_CHANGED, {}, { timeout: 5000 })).toBeInTheDocument()
  })

  it('asks for the passphrase again when a save is refused because it was changed elsewhere, the draft kept', async () => {
    rememberKey(tenantKey)
    putResponse = { status: 409, body: { error: 'key_changed' } }
    panel(null)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByPlaceholderText('Text or Markdown. Kept encrypted in the VM notes on Proxmox.'), { target: { value: 'typed before the change' } })
    keyInfo = changedKeyInfo({ salt: SALT, proofHash: (await deriveSecureKey(NEW_PASS, SALT, IT)).proofHash, previousKeys: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    // The message first shows in the editor, then under the passphrase field once the panel locks.
    await screen.findByLabelText('Passphrase')
    expect(screen.getByText(KEY_CHANGED)).toBeInTheDocument()
    await unlockWith(NEW_PASS)
    expect(await screen.findByDisplayValue('typed before the change', {}, { timeout: 5000 })).toBeInTheDocument()
  })

  it('checks a typed passphrase against the key as it is now, not as it was when the panel loaded', async () => {
    panel(null)
    await screen.findByLabelText('Passphrase')
    // Changed in another browser, from PASS to NEW_PASS, after this panel read the key.
    keyInfo = { ...keyInfo, proofHash: (await deriveSecureKey(NEW_PASS, SALT, IT)).proofHash }
    await unlockWith(NEW_PASS)
    expect(await screen.findByText('No secure notes for this VM.', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument()
  })

  it('lets the tenant be unlocked under a note opened with its own passphrase, so it can be edited', async () => {
    panel(await sealSecureNote('from before the reset', oldKey))
    await unlockWith(OLD_PASS, 'Open with its passphrase')
    expect(await screen.findByText('from before the reset', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()

    await unlockWith(PASS)
    expect(await screen.findByRole('button', { name: 'Edit' }, { timeout: 5000 })).toBeInTheDocument()
  })

  it('downloads the recovery kit: what the current passphrase needs to open earlier notes outside ProxCenter', async () => {
    keyInfo = changedKeyInfo()
    panel(null)
    await openMenu('Download the recovery kit')
    await waitFor(() => expect(downloadJson).toHaveBeenCalledTimes(1))
    expect(vi.mocked(downloadJson).mock.calls[0]).toEqual([
      { format: 'pxc-secure-kit:v1', salt: changed.key.salt, iterations: IT, previousKeys: changed.previousKeys },
      'proxcenter-secure-notes-recovery-kit.json',
    ])
  })

  it('offers no passphrase option to a user who cannot change it, while there is no kit to download', async () => {
    rememberKey(tenantKey)
    panel(null)
    await screen.findByText('No secure notes for this VM.')
    expect(screen.queryByRole('button', { name: 'Passphrase options' })).not.toBeInTheDocument()
  })

  it('offers only the kit to a user who cannot change the passphrase', async () => {
    keyInfo = changedKeyInfo()
    panel(null)
    fireEvent.click(await screen.findByRole('button', { name: 'Passphrase options' }))
    expect(await screen.findByRole('menuitem', { name: /^Download the recovery kit/ })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /Change the passphrase/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /Reset/ })).not.toBeInTheDocument()
  })
})
