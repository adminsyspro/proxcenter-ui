/**
 * The SMTP part of the notifications tab and the rest of its form: every
 * field and switch ends in the saved payload, the connection test and the
 * test e-mail report their outcome, and a failed load or save says so.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'

import { renderWithProviders, screen, fireEvent, waitFor } from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import NotificationsTab from './NotificationsTab'

vi.mock('@/contexts/LicenseContext', async importOriginal => {
  const actual = await importOriginal<typeof import('@/contexts/LicenseContext')>()

  return { ...actual, useLicense: () => ({ hasFeature: () => false }) }
})

const BASE = '*/api/v1/orchestrator/notifications'

const STORED = {
  email: {
    enabled: true,
    smtp_host: 'smtp.example.com',
    smtp_port: 587,
    smtp_user: 'user@example.com',
    smtp_from: 'noreply@example.com',
    smtp_from_name: 'ProxCenter',
    use_tls: false,
    use_starttls: true,
    skip_verify: false,
    default_recipients: ['admin@example.com'],
  },
  enable_alerts: true,
  min_severity: 'info',
  rate_limit_per_hour: 100,
}

let saved: Record<string, unknown> | null = null
let posts: Array<{ path: string; body: Record<string, unknown> }> = []

function seed(stored: Record<string, unknown> | null = STORED) {
  saved = null
  posts = []
  server.use(
    http.get(`${BASE}/settings`, () => HttpResponse.json(stored)),
    http.put(`${BASE}/settings`, async ({ request }) => {
      saved = (await request.json()) as Record<string, unknown>

      return HttpResponse.json({ success: true })
    }),
    http.post(`${BASE}/test-connection`, async ({ request }) => {
      posts.push({ path: 'test-connection', body: (await request.json()) as Record<string, unknown> })

      return HttpResponse.json({ success: true })
    }),
    http.post(`${BASE}/test`, async ({ request }) => {
      posts.push({ path: 'test', body: (await request.json()) as Record<string, unknown> })

      return HttpResponse.json({ success: true })
    }),
  )
}

const saveButton = () => screen.getByRole('button', { name: 'Save' })

const savedEmail = () => (saved?.email ?? {}) as Record<string, unknown>

async function renderTab() {
  renderWithProviders(<NotificationsTab />)
  await screen.findByLabelText('SMTP Server')
}

const switchNamed = (name: RegExp) => screen.getByRole('switch', { name })

// The global minimum severity has no accessible name of its own and sits last.
const globalSeverity = () => screen.getAllByRole('combobox').at(-1) as HTMLElement

beforeEach(() => {
  seed()
})

afterEach(() => {
  cleanup()
})

describe('NotificationsTab SMTP settings', () => {
  it('saves every edited SMTP field', async () => {
    await renderTab()

    const edits: Array<[string, string]> = [
      ['SMTP Server', 'mail.example.org'],
      ['SMTP Port', '465'],
      ['Username', 'bot@example.org'],
      ['Password', 's3cret'],
      ['Sender email', 'alerts@example.org'],
      ['Sender name', 'Ops'],
    ]
    for (const [label, value] of edits) fireEvent.change(screen.getByLabelText(label), { target: { value } })
    fireEvent.click(switchNamed(/TLS direct/))
    fireEvent.click(switchNamed(/Not recommended in production|Ignore certificate errors/))
    fireEvent.click(saveButton())

    await waitFor(() => expect(saved).not.toBeNull())
    expect(savedEmail()).toMatchObject({
      smtp_host: 'mail.example.org',
      smtp_port: 465,
      smtp_user: 'bot@example.org',
      smtp_password: 's3cret',
      smtp_from: 'alerts@example.org',
      smtp_from_name: 'Ops',
      use_tls: true,
      use_starttls: false,
      skip_verify: true,
    })
    expect(await screen.findByText('Settings saved successfully')).not.toBeNull()
  })

  it('switches back to STARTTLS, which turns direct TLS off', async () => {
    seed({ ...STORED, email: { ...STORED.email, use_tls: true, use_starttls: false } })
    await renderTab()

    fireEvent.click(switchNamed(/STARTTLS/))
    fireEvent.click(saveButton())

    await waitFor(() => expect(saved).not.toBeNull())
    expect(savedEmail()).toMatchObject({ use_starttls: true, use_tls: false })
  })

  it('turns e-mail off from its switch', async () => {
    await renderTab()

    fireEvent.click(switchNamed(/^Enabled$/))
    expect(switchNamed(/^Disabled$/)).not.toBeNull()
    fireEvent.click(saveButton())

    await waitFor(() => expect(saved).not.toBeNull())
    expect(savedEmail().enabled).toBe(false)
  })

  it('reveals the password on demand', async () => {
    await renderTab()

    const password = screen.getByLabelText('Password') as HTMLInputElement
    expect(password.type).toBe('password')
    fireEvent.click(document.querySelector('i.ri-eye-line')?.closest('button') as HTMLButtonElement)

    expect(password.type).toBe('text')
  })

  it('fills an empty stored e-mail block with the defaults', async () => {
    seed({ min_severity: '', rate_limit_per_hour: 100 })
    await renderTab()

    expect((screen.getByLabelText('SMTP Server') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('SMTP Port') as HTMLInputElement).value).toBe('587')
    expect((switchNamed(/STARTTLS/) as HTMLInputElement).checked).toBe(true)
    expect(globalSeverity().textContent).toContain('Warnings and critical')
  })
})

describe('NotificationsTab connection test and test e-mail', () => {
  it('reports a successful connection test with the typed config', async () => {
    await renderTab()

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    expect(await screen.findByText('SMTP connection successful!')).not.toBeNull()
    expect(posts[0].body).toMatchObject({ locale: 'en', config: { smtp_host: 'smtp.example.com' } })
  })

  it('reports a refused connection with the server reason', async () => {
    server.use(http.post(`${BASE}/test-connection`, () => HttpResponse.json({ success: false, error: 'auth failed' })))
    await renderTab()

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    expect(await screen.findByText('Connection failed: auth failed')).not.toBeNull()
  })

  it('reports a connection test that errors out', async () => {
    server.use(http.post(`${BASE}/test-connection`, () => HttpResponse.json({ error: 'orchestrator down' }, { status: 502 })))
    await renderTab()

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    expect(await screen.findByText('Error: orchestrator down')).not.toBeNull()
  })

  it('sends a test e-mail to the typed address', async () => {
    await renderTab()

    fireEvent.change(screen.getByLabelText('Test email'), { target: { value: 'me@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send test' }))

    expect(await screen.findByText('Test email sent to me@example.com')).not.toBeNull()
    expect(posts.find(p => p.path === 'test')?.body).toMatchObject({ recipient: 'me@example.com', locale: 'en' })

    const alert = screen.getByText('Test email sent to me@example.com').closest('[role="alert"]') as HTMLElement
    fireEvent.click(within(alert).getByRole('button', { name: /close/i }))
    await waitFor(() => expect(screen.queryByText('Test email sent to me@example.com')).toBeNull())
  })

  it('reports a test e-mail that could not be sent', async () => {
    server.use(http.post(`${BASE}/test`, () => HttpResponse.json({ error: 'mailbox unavailable' }, { status: 502 })))
    await renderTab()

    fireEvent.change(screen.getByLabelText('Test email'), { target: { value: 'me@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send test' }))

    expect(await screen.findByText('Send failed: mailbox unavailable')).not.toBeNull()
  })
})

describe('NotificationsTab categories and filters', () => {
  it('saves the categories, a per-category severity and the filters', async () => {
    seed({ ...STORED, category_min_severity: { backup: 'critical' } })
    await renderTab()

    for (const name of [/^Migrations/, /^Backups/, /^Replication/, /^Maintenance/, /^Available updates/, /^Micro-segmentation/, /^Reports/]) {
      fireEvent.click(switchNamed(name))
    }

    // Migrations, backups, replication and maintenance are now off: only the
    // alerts row keeps its own severity picker.
    const categoryPickers = screen.getAllByRole('combobox', { name: 'Minimum severity' })
    fireEvent.mouseDown(categoryPickers[0])
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Critical only'))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    fireEvent.mouseDown(globalSeverity())
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Warnings and critical'))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    fireEvent.change(screen.getByLabelText('Rate limit per hour'), { target: { value: '20' } })
    fireEvent.change(screen.getByLabelText('ProxCenter public URL'), { target: { value: 'https://pxc.example.com' } })
    fireEvent.click(saveButton())

    await waitFor(() => expect(saved).not.toBeNull())
    expect(saved).toMatchObject({
      enable_alerts: true,
      enable_migrations: false,
      enable_backups: false,
      enable_replication: false,
      enable_maintenance: false,
      enable_updates: true,
      enable_microseg: true,
      enable_reports: false,
      min_severity: 'warning',
      rate_limit_per_hour: 20,
      public_url: 'https://pxc.example.com',
      category_min_severity: { backup: 'critical', alert: 'critical' },
    })
  })

  it('puts a category back on the default severity', async () => {
    seed({ ...STORED, category_min_severity: { alert: 'critical' } })
    await renderTab()

    fireEvent.mouseDown(screen.getAllByRole('combobox', { name: 'Minimum severity' })[0])
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Inherit (default)'))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    fireEvent.click(saveButton())

    await waitFor(() => expect(saved).not.toBeNull())
    expect(saved?.category_min_severity).toEqual({})
  })

  it('turns the alerts category off', async () => {
    await renderTab()

    fireEvent.click(switchNamed(/^Alerts/))
    fireEvent.click(saveButton())

    await waitFor(() => expect(saved).not.toBeNull())
    expect(saved?.enable_alerts).toBe(false)
  })
})

describe('NotificationsTab load and save failures', () => {
  it('says the orchestrator is unreachable when nothing is stored', async () => {
    seed(null)
    renderWithProviders(<NotificationsTab />)

    expect(
      await screen.findByText('Unable to load notification settings. Verify that the orchestrator is running.'),
    ).not.toBeNull()
  })

  it('shows the load error with the route reason', async () => {
    server.use(http.get(`${BASE}/settings`, () => HttpResponse.json({ error: 'orchestrator down' }, { status: 502 })))
    renderWithProviders(<NotificationsTab />)

    expect(
      await screen.findByText('Unable to load notification settings. Verify that the orchestrator is running.'),
    ).not.toBeNull()
  })

  it('reloads the stored settings on Reset and says why a reload failed', async () => {
    await renderTab()

    fireEvent.change(screen.getByLabelText('SMTP Server'), { target: { value: 'edited.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(await screen.findByDisplayValue('smtp.example.com')).not.toBeNull()

    server.use(http.get(`${BASE}/settings`, () => HttpResponse.json({ error: 'orchestrator down' }, { status: 502 })))
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(await screen.findByText('Error loading: orchestrator down')).not.toBeNull()
  })

  it('shows the save error with the route reason', async () => {
    server.use(http.put(`${BASE}/settings`, () => HttpResponse.json({ error: 'invalid port' }, { status: 400 })))
    await renderTab()

    fireEvent.click(saveButton())

    expect(await screen.findByText('Error saving: invalid port')).not.toBeNull()
  })
})
