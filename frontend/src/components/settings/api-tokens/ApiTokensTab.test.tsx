import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { useLicenseMock } = vi.hoisted(() => ({
  useLicenseMock: vi.fn(() => ({ hasFeature: (): boolean => true, loading: false })),
}))

vi.mock('@/contexts/LicenseContext', () => ({
  useLicense: useLicenseMock,
  Features: { API_ACCESS: 'api_access' },
}))

import { renderWithProviders } from '@/__tests__/setup/renderWithProviders'
import ApiTokensTab from './ApiTokensTab'
import en from '@/messages/en.json'

// Fix round 1, finding 2 (C3): a message bundle whose dialog.confirm is a
// sentinel no source literal would ever match. renderWithProviders always
// renders English regardless of `locale` (it hardcodes enMessages), so the
// earlier attempt of sourcing the expectation from en.json's own value could
// never distinguish t('dialog.confirm') from a hardcoded "Confirm" literal —
// both happened to equal "Confirm". This sentinel closes that gap: passing
// this bundle to renderWithProviders is the only way the button's text can
// ever equal CONFIRM_SENTINEL.
const CONFIRM_SENTINEL = '__CONFIRM_SENTINEL__'

// renderWithProviders always renders the English bundle, so the labels the
// component emits are exactly these -- sourcing them from the bundle keeps the
// selectors honest through the revoke -> delete key rename.
const enTokens = (en as any).settings.apiTokens

function messagesWithSentinelConfirm() {
  const base = en as any
  return {
    ...base,
    settings: {
      ...base.settings,
      apiTokens: {
        ...base.settings.apiTokens,
        dialog: {
          ...base.settings.apiTokens.dialog,
          confirm: CONFIRM_SENTINEL,
        },
      },
    },
  }
}

const TOKEN_ROW = {
  id: 'tok-1',
  tenantId: 'default',
  tenant: { name: 'Provider' },
  name: 'prometheus-prod',
  description: null,
  tokenPrefix: 'pxc_Ab12Cd34',
  scopes: ['vms:read'],
  connectionIds: null,
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: '2026-07-28T10:00:00.000Z',
  lastUsedIp: '203.0.113.9',
  rateLimitPerMin: 600,
  createdByUserId: 'admin-1',
  createdByEmail: 'admin@example.com',
  createdAt: '2026-07-01T10:00:00.000Z',
}

// #632: a token minted before the frozen-email column existed, whose creator
// account has since been deleted -- both provenance fields are null. Kept out
// of the default fixture on purpose: a permanent second row would make the
// single-row queries the other tests rely on (tenant name, delete button)
// ambiguous, so only the creator-column test opts into it.
const ORPHANED_TOKEN_ROW = {
  ...TOKEN_ROW,
  id: 'tok-orphan',
  name: 'legacy-exporter',
  tokenPrefix: 'pxc_Zz99Yy88',
  createdByUserId: null,
  createdByEmail: null,
}

// A row soft-revoked back when the delete button wrote revoked_at instead of
// removing the row. Nothing produces these any more, but existing databases
// hold them, so the grid still has to handle them -- see the dedicated test at
// the bottom of this file. Also kept out of the default fixture to preserve
// the single-row queries above.
const LEGACY_REVOKED_TOKEN_ROW = {
  ...TOKEN_ROW,
  id: 'tok-legacy-revoked',
  name: 'retired-exporter',
  tokenPrefix: 'pxc_Rr77Vv66',
  revokedAt: '2026-03-01T09:00:00.000Z',
}

// Fix round 1, finding 1: tenant + connection plumbing fixtures. Mutable so
// individual tests can override before rendering (reset to these defaults
// in beforeEach).
let tenantsFetchOk = true
let connectionsFetchOk = true
let rotateStatus = 200
let editStatus = 200
let editAnswer: any
let tokensFixture: any[] = []
let tenantsFixture: any[] = []
let vdcsFixture: any[] = []
let connectionsFixture: any[] = []

function resetFixtures() {
  rotateStatus = 200
  editStatus = 200
  editAnswer = { data: { current: ['mcp:use'], grantable: ['mcp:use', 'vms:read', 'nodes:read', 'vms:power'] } }
  tenantsFetchOk = true
  connectionsFetchOk = true
  tokensFixture = [TOKEN_ROW]
  tenantsFixture = [
    { id: 'default', name: 'Provider', enabled: true },
    { id: 'tenant-a', name: 'Tenant A', enabled: true },
  ]
  vdcsFixture = []
  connectionsFixture = [
    { id: 'conn-default', tenantId: 'default', name: 'Provider PVE' },
    { id: 'conn-a', tenantId: 'tenant-a', name: 'Tenant A PVE' },
  ]
}

beforeEach(() => {
  // Reset to the "licensed" default before every test: test 2 overrides this
  // for its own render, and mockReturnValue is sticky (unlike Once) so it
  // must be re-applied here or the override would leak into later tests.
  useLicenseMock.mockReturnValue({ hasFeature: () => true, loading: false })
  resetFixtures()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/settings/api-tokens' && (!init || init.method === undefined)) {
      return new Response(JSON.stringify({ data: tokensFixture }), { status: 200 })
    }
    if (url === '/api/v1/settings/api-tokens' && init?.method === 'POST') {
      return new Response(
        JSON.stringify({ data: { token: { ...TOKEN_ROW, id: 'tok-2' }, secret: 'pxc_SECRETVALUE' } }),
        { status: 201 },
      )
    }
    if (url.endsWith('/rotate') && init?.method === 'POST') {
      if (rotateStatus !== 200) return new Response(JSON.stringify({ error: 'refused' }), { status: rotateStatus })
      tokensFixture = [{ ...TOKEN_ROW, tokenPrefix: 'pxc_Nn99Ww00' }]
      return new Response(JSON.stringify({ data: { token: tokensFixture[0], secret: 'pxc_ROTATEDSECRET' } }), { status: 200 })
    }
    if (url === '/api/v1/settings/api-tokens/grantable-scopes?tokenId=tok-1') return new Response(JSON.stringify(editAnswer), { status: 200 })
    if (url === '/api/v1/settings/api-tokens/tok-1' && init?.method === 'PATCH') {
      if (editStatus !== 200) return new Response(JSON.stringify({ error: 'The creator does not hold it', scope: 'vms:power' }), { status: editStatus })
      tokensFixture = [{ ...TOKEN_ROW, scopes: JSON.parse(init.body as string).scopes }]
      return new Response(JSON.stringify({ data: tokensFixture[0] }), { status: 200 })
    }
    if (url.startsWith('/api/v1/settings/api-tokens/') && init?.method === 'DELETE') {
      // The route no longer answers with a revocation stamp: the row is gone.
      // Echo back the id from the path so a test can delete any row it likes.
      return new Response(
        JSON.stringify({ data: { id: url.slice('/api/v1/settings/api-tokens/'.length), deleted: true } }),
        { status: 200 },
      )
    }
    if (url === '/api/v1/tenants') {
      return tenantsFetchOk
        ? new Response(JSON.stringify({ data: tenantsFixture }), { status: 200 })
        : new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })
    }
    if (url === '/api/v1/admin/vdcs') {
      return new Response(JSON.stringify({ data: vdcsFixture }), { status: 200 })
    }
    if (url === '/api/v1/admin/connections?type=pve') {
      return connectionsFetchOk
        ? new Response(JSON.stringify({ data: connectionsFixture }), { status: 200 })
        : new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })
    }
    return new Response('{}', { status: 404 })
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
})

// Opens the create dialog and waits for the tenant + connection selectors to
// finish loading (3 comboboxes: expiration, tenant, connections).
// The Read level of the VMs row of the create dialog's scope picker.
function vmsReadButton(dialog: HTMLElement) {
  const levels = within(dialog).getByRole('group', { name: enTokens.dialog.domains.vms })
  return within(levels).getByRole('button', { name: enTokens.dialog.access.read })
}

async function openDialogWithTenantSelector() {
  renderWithProviders(<ApiTokensTab />)
  await screen.findByText('pxc_Ab12Cd34')
  await userEvent.click(screen.getByRole('button', { name: /new token/i }))
  const dialog = await screen.findByRole('dialog')
  await waitFor(() => {
    expect(within(dialog).getAllByRole('combobox').length).toBeGreaterThanOrEqual(3)
  })
  return dialog
}

function lastPostBody() {
  const call = vi
    .mocked(fetch)
    .mock.calls.find(([url, init]: any) => url === '/api/v1/settings/api-tokens' && init?.method === 'POST')
  expect(call, 'expected a POST to /api/v1/settings/api-tokens').toBeDefined()
  return JSON.parse((call as any)[1].body)
}

describe('ApiTokensTab', () => {
  it('lists tokens with prefix, scopes and last-used IP', async () => {
    renderWithProviders(<ApiTokensTab />)
    expect(await screen.findByText('pxc_Ab12Cd34')).toBeInTheDocument()
    expect(screen.getByText('prometheus-prod')).toBeInTheDocument()
    expect(screen.getByText('vms:read')).toBeInTheDocument()
    expect(screen.getByText(/203\.0\.113\.9/)).toBeInTheDocument()
  })

  // Write scopes stand out from read ones, and the destructive ones stand out
  // from the rest of the write scopes.
  it('colours write scope chips in warning and destructive ones in error', async () => {
    tokensFixture = [{ ...TOKEN_ROW, scopes: ['vms:read', 'vms:power'] }, { ...TOKEN_ROW, id: 'tok_2', scopes: ['vms:delete'] }]
    renderWithProviders(<ApiTokensTab />)
    const readChip = (await screen.findByText('vms:read')).closest('.MuiChip-root') as HTMLElement
    const writeChip = screen.getByText('vms:power').closest('.MuiChip-root') as HTMLElement
    const destructiveChip = screen.getByText('vms:delete').closest('.MuiChip-root') as HTMLElement
    expect(readChip.className).toContain('MuiChip-colorDefault')
    expect(writeChip.className).toContain('MuiChip-colorWarning')
    expect(destructiveChip.className).toContain('MuiChip-colorError')
  })

  // One line per row: past two scopes the cell shows the two most sensitive
  // ones and a "+N" chip, the full list on hover.
  it('keeps the scopes on one line: the two most sensitive first, the rest behind +N', async () => {
    const scopes = ['vms:read', 'nodes:read', 'vms:power', 'storage:read', 'vms:delete']
    tokensFixture = [{ ...TOKEN_ROW, scopes }]
    renderWithProviders(<ApiTokensTab />)
    const more = await screen.findByText('+3')
    const cell = more.closest('.MuiDataGrid-cell') as HTMLElement
    const inline = [...cell.querySelectorAll('.MuiChip-root')].map(c => c.textContent)
    expect(inline).toEqual(['vms:delete', 'vms:power', '+3'])

    await userEvent.hover(more)
    const tooltip = await screen.findByRole('tooltip')
    expect([...tooltip.querySelectorAll('.MuiChip-root')].map(c => c.textContent)).toEqual(scopes)
    expect(within(tooltip).getByText('vms:delete').closest('.MuiChip-root')?.className).toContain('MuiChip-colorError')
    expect(within(tooltip).getByText('vms:power').closest('.MuiChip-root')?.className).toContain('MuiChip-colorWarning')
    expect(within(tooltip).getByText('vms:read').closest('.MuiChip-root')?.className).toContain('MuiChip-colorDefault')
  })

  it('shows no +N chip when every scope fits', async () => {
    tokensFixture = [{ ...TOKEN_ROW, scopes: ['vms:read', 'nodes:read'] }]
    renderWithProviders(<ApiTokensTab />)
    const chip = await screen.findByText('nodes:read')
    const cell = chip.closest('.MuiDataGrid-cell') as HTMLElement
    expect([...cell.querySelectorAll('.MuiChip-root')].map(c => c.textContent)).toEqual(['vms:read', 'nodes:read'])
  })

  it('no longer calls the tokens read-only', async () => {
    renderWithProviders(<ApiTokensTab />)
    expect(await screen.findByText(enTokens.subtitle)).toBeInTheDocument()
    expect(enTokens.subtitle).not.toMatch(/read-only/i)
  })

  // #827: this tab is where an admin has just minted a token and wonders what
  // it can call. A real link (not a router push) so it can open in a new tab.
  it('links to the in-product API reference', async () => {
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    expect(screen.getByRole('link', { name: /api reference/i })).toHaveAttribute('href', '/settings/api-reference')
  })

  // Owner feedback round: a Tenant column, showing the NAME the server joins
  // in (never the raw tenantId), and a key icon leading every row's identity
  // cell -- both plain, non-monospace text stays selectable.
  it('shows the tenant name (not the id) in a dedicated column', async () => {
    renderWithProviders(<ApiTokensTab />)
    const prefixCell = await screen.findByText('pxc_Ab12Cd34')
    expect(screen.getByText('Provider')).toBeInTheDocument()
    expect(screen.queryByText('default')).not.toBeInTheDocument()
    const row = prefixCell.closest('.MuiDataGrid-row') as HTMLElement
    expect(row.querySelector('i.ri-key-2-line')).not.toBeNull()
  })

  // #632 (offboarding): the grid used to show no provenance at all, so an
  // admin processing a departure could not tie a live credential to a person.
  // Both halves of the new column are covered here: the frozen creator email,
  // and the fallback for rows that never captured one (pre-fix tokens whose
  // creator account is gone, or tokens minted without a user session).
  it('shows the creator email, falling back to the unknown label when it is null', async () => {
    tokensFixture = [TOKEN_ROW, ORPHANED_TOKEN_ROW]
    renderWithProviders(<ApiTokensTab />)

    const namedRow = (await screen.findByText('pxc_Ab12Cd34')).closest('.MuiDataGrid-row') as HTMLElement
    expect(screen.getByText(enTokens.columns.createdBy)).toBeInTheDocument()
    expect(within(namedRow).getByText('admin@example.com')).toBeInTheDocument()

    // Empty cell would be the regression: the row must carry the explicit
    // "unknown" label, and must not borrow the other row's email.
    const orphanedRow = screen.getByText('pxc_Zz99Yy88').closest('.MuiDataGrid-row') as HTMLElement
    expect(within(orphanedRow).getByText(enTokens.unknownCreator)).toBeInTheDocument()
    expect(within(orphanedRow).queryByText('admin@example.com')).not.toBeInTheDocument()
  })

  it('shows the add-on upsell instead of the list when the option is missing', async () => {
    useLicenseMock.mockReturnValue({ hasFeature: () => false, loading: false })
    renderWithProviders(<ApiTokensTab />)
    // Fix round 1, finding 3: assert the upsell actually renders (FeatureGuard's
    // heading + add-on chip + the interpolated feature name), not merely that
    // the token list is absent -- an empty div or a crash boundary would also
    // satisfy an absence-only assertion.
    expect(await screen.findByText('Add-on required')).toBeInTheDocument()
    expect(screen.getByText('Add-on')).toBeInTheDocument()
    expect(screen.getByText(/ProxCenter API Access/)).toBeInTheDocument()
    expect(screen.queryByText('pxc_Ab12Cd34')).not.toBeInTheDocument()
  })

  it('deletes a token after confirmation', async () => {
    renderWithProviders(<ApiTokensTab />, { messages: messagesWithSentinelConfirm() })
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: enTokens.delete }))
    await userEvent.click(screen.getByRole('button', { name: CONFIRM_SENTINEL }))
    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/v1/settings/api-tokens/tok-1',
        expect.objectContaining({ method: 'DELETE' }),
      )
    })
  })

  it('reveals the created secret exactly once, with an explicit warning', async () => {
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: /new token/i }))
    // Scoped to the dialog: the DataGrid's "Name" column menu button also
    // carries an accessible name matching /name/i outside this scope.
    const dialog = await screen.findByRole('dialog')
    await userEvent.type(within(dialog).getByLabelText(/name/i), 'ci-runner')
    await userEvent.click(vmsReadButton(dialog))
    await userEvent.click(within(dialog).getByRole('button', { name: /^create$/i }))
    expect(await screen.findByText('pxc_SECRETVALUE')).toBeInTheDocument()
    expect(screen.getByText(/never be shown again/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /done/i }))
    await waitFor(() => {
      expect(screen.queryByText('pxc_SECRETVALUE')).not.toBeInTheDocument()
    })
  })

  // --- Fix round 1, finding 1: tenant + connection selectors -----------

  // Owner feedback round: the tenant dropdown reuses the Tenants settings tab
  // icon, and a PVE connection carries the PROXMOX MARK rather than a generic
  // glyph -- the convention the rest of the app already follows in
  // MigrateVmDialog's target-cluster selector. Both match the icon+label Stack
  // pattern the scope domain rows use in the create dialog.
  // (ri-link was tried first and rejected by the owner as the wrong icon.)
  it('shows the app icon vocabulary on the tenant and connection options', async () => {
    const dialog = await openDialogWithTenantSelector()

    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[1])
    const tenantOption = await screen.findByRole('option', { name: 'Tenant A' })
    expect(tenantOption.querySelector('i.ri-building-line')).not.toBeNull()
    await userEvent.keyboard('{Escape}')

    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[2])
    const connectionOption = await screen.findByRole('option', { name: 'Provider PVE' })
    const mark = connectionOption.querySelector('img')
    expect(mark).not.toBeNull()
    expect(mark?.getAttribute('src')).toMatch(/proxmox-logo(-dark)?\.svg$/)
    // The checkbox this multi-select relies on must survive the icon addition.
    expect(within(connectionOption).getByRole('checkbox')).not.toBeNull()
    await userEvent.keyboard('{Escape}')
  })

  it('sends the selected non-default tenant id', async () => {
    const dialog = await openDialogWithTenantSelector()
    await userEvent.type(within(dialog).getByLabelText(/name/i), 'ci-tenant-a')
    await userEvent.click(vmsReadButton(dialog))

    const tenantCombobox = within(dialog).getAllByRole('combobox')[1]
    fireEvent.mouseDown(tenantCombobox)
    await userEvent.click(await screen.findByRole('option', { name: 'Tenant A' }))

    await userEvent.click(within(dialog).getByRole('button', { name: /^create$/i }))

    await waitFor(() => {
      expect(lastPostBody().tenantId).toBe('tenant-a')
    })
  })

  it('sends exactly the selected connection ids', async () => {
    const dialog = await openDialogWithTenantSelector()
    await userEvent.type(within(dialog).getByLabelText(/name/i), 'ci-conn-a')
    await userEvent.click(vmsReadButton(dialog))

    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[1])
    await userEvent.click(await screen.findByRole('option', { name: 'Tenant A' }))

    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[2])
    await userEvent.click(await screen.findByRole('option', { name: 'Tenant A PVE' }))
    await userEvent.keyboard('{Escape}')

    await userEvent.click(within(dialog).getByRole('button', { name: /^create$/i }))

    await waitFor(() => {
      expect(lastPostBody().connectionIds).toEqual(['conn-a'])
    })
  })

  it('clears the connection selection when the tenant changes', async () => {
    const dialog = await openDialogWithTenantSelector()
    await userEvent.type(within(dialog).getByLabelText(/name/i), 'ci-switch')
    await userEvent.click(vmsReadButton(dialog))

    // Pick tenant-a, then its connection.
    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[1])
    await userEvent.click(await screen.findByRole('option', { name: 'Tenant A' }))
    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[2])
    await userEvent.click(await screen.findByRole('option', { name: 'Tenant A PVE' }))
    await userEvent.keyboard('{Escape}')

    // Switch back to the default tenant: a stale tenant-a connection id
    // would either be rejected server-side or, worse, silently scope the
    // token against the wrong tenant's connection.
    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[1])
    await userEvent.click(await screen.findByRole('option', { name: 'Provider' }))

    await userEvent.click(within(dialog).getByRole('button', { name: /^create$/i }))

    await waitFor(() => {
      const body = lastPostBody()
      expect(body.tenantId).toBe('default')
      expect(body.connectionIds).toBeNull()
    })
  })

  it('still allows creation when the tenants fetch fails', async () => {
    tenantsFetchOk = false
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: /new token/i }))
    const dialog = await screen.findByRole('dialog')

    // Degrades to the pre-fix UI: no tenant selector, plain free-text
    // connections field (a single combobox: expiration only).
    await waitFor(() => {
      expect(within(dialog).getAllByRole('combobox').length).toBe(1)
    })
    expect(within(dialog).queryByLabelText(/^tenant$/i)).not.toBeInTheDocument()

    await userEvent.type(within(dialog).getByLabelText(/name/i), 'ci-fallback')
    await userEvent.click(vmsReadButton(dialog))
    await userEvent.click(within(dialog).getByRole('button', { name: /^create$/i }))

    expect(await screen.findByText('pxc_SECRETVALUE')).toBeInTheDocument()
    expect(lastPostBody().tenantId).toBeUndefined()
  })

  // Fix round 4 (owner-reported): the scopes used to render as one run-on
  // line ("vms:readnodes:readstorage:read..."). The picker now shows one row
  // per domain, each with the app's icon for that domain and its own
  // None | Read | Write choice.
  it('lays out one row per scope domain with a matching domain icon', async () => {
    const dialog = await openDialogWithTenantSelector()

    const domainIcons: Record<string, string> = {
      vms: 'ri-computer-line',
      nodes: 'ri-server-line',
      storage: 'ri-hard-drive-2-line',
      backups: 'ri-save-line',
      automation: 'ri-robot-line',
      alerts: 'ri-alarm-warning-line',
      reports: 'ri-file-list-3-line',
    }

    const rows = Object.entries(domainIcons).map(([domain, iconClass]) => {
      const levels = within(dialog).getByRole('group', { name: enTokens.dialog.domains[domain] })
      const row = levels.closest('[data-domain]') as HTMLElement
      expect(row, `expected a row for ${domain}`).not.toBeNull()
      expect(row.querySelector(`i.${iconClass}`), `expected ${iconClass} on the ${domain} row`).not.toBeNull()
      for (const level of ['none', 'read', 'write']) {
        expect(within(levels).getByRole('button', { name: enTokens.dialog.access[level] })).toBeInTheDocument()
      }
      return row
    })

    // Distinct sibling rows of one list, never nested in each other.
    const container = rows[0].parentElement
    rows.forEach(row => expect(row.parentElement).toBe(container))
    expect(new Set(rows).size).toBe(rows.length)
  })

  it('still offers the free-text connections field when only the connections fetch fails', async () => {
    // Fix round 2, finding 1: tenants load fine (tenantsAvailable=true) but
    // the connections fetch fails independently. Before the fix, the render
    // branched on tenantsAvailable alone, so the multi-select rendered with
    // zero options and the free-text fallback never appeared -- a dead end.
    connectionsFetchOk = false
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: /new token/i }))
    const dialog = await screen.findByRole('dialog')

    // Tenant selector still present (tenants loaded), but the connections
    // control degrades to free text: 2 comboboxes (expiration, tenant), no
    // third combobox for connections.
    await waitFor(() => {
      expect(within(dialog).getAllByRole('combobox').length).toBe(2)
    })

    await userEvent.type(within(dialog).getByLabelText(/name/i), 'ci-conn-fallback')
    await userEvent.click(vmsReadButton(dialog))
    await userEvent.type(within(dialog).getByLabelText(/connections/i), 'conn-x, conn-y')
    await userEvent.click(within(dialog).getByRole('button', { name: /^create$/i }))

    await waitFor(() => {
      expect(lastPostBody().connectionIds).toEqual(['conn-x', 'conn-y'])
    })
  })

  // Owner-reported regression: the actions cell rendered the "Revoked" chip
  // INSTEAD of the delete button, so a legacy soft-revoked row was stuck in the
  // grid with no way to remove it -- while the backend deletes such a row
  // happily. Both halves are asserted: the chip stays (the row really is dead
  // and the grid must keep saying so) and the button is there TOO.
  //
  // Two rows on purpose, one revoked and one live: every delete button is
  // reached through its own row (found by prefix) the way the tests above do,
  // so an ambiguous screen-wide selector cannot pass this by accident.
  it('offers the delete button on a legacy revoked row, alongside the Revoked chip', async () => {
    tokensFixture = [TOKEN_ROW, LEGACY_REVOKED_TOKEN_ROW]
    renderWithProviders(<ApiTokensTab />, { messages: messagesWithSentinelConfirm() })

    const revokedRow = (await screen.findByText('pxc_Rr77Vv66')).closest('.MuiDataGrid-row') as HTMLElement
    const liveRow = screen.getByText('pxc_Ab12Cd34').closest('.MuiDataGrid-row') as HTMLElement

    // The chip belongs to the revoked row and to it alone.
    expect(within(revokedRow).getByText(enTokens.revoked)).toBeInTheDocument()
    expect(within(liveRow).queryByText(enTokens.revoked)).not.toBeInTheDocument()

    // ...and the action is offered on BOTH rows.
    const revokedRowButton = within(revokedRow).getByRole('button', { name: enTokens.delete })
    expect(within(liveRow).getByRole('button', { name: enTokens.delete })).toBeInTheDocument()

    // And it actually works: the DELETE goes to the revoked row's own id.
    await userEvent.click(revokedRowButton)
    await userEvent.click(screen.getByRole('button', { name: CONFIRM_SENTINEL }))
    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/v1/settings/api-tokens/tok-legacy-revoked',
        expect.objectContaining({ method: 'DELETE' }),
      )
    })
  })

  it('rotates a token after confirmation, shows the new secret once and reloads the list', async () => {
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: enTokens.rotate }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(enTokens.rotateConfirm)).toBeInTheDocument()
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith('/api/v1/settings/api-tokens/tok-1/rotate', expect.anything())

    await userEvent.click(within(dialog).getByRole('button', { name: enTokens.rotate }))
    expect(await screen.findByText('pxc_ROTATEDSECRET')).toBeInTheDocument()
    expect(screen.getByText(/never be shown again/i)).toBeInTheDocument()
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('/api/v1/settings/api-tokens/tok-1/rotate', expect.objectContaining({ method: 'POST' }))
    expect(await screen.findByText('pxc_Nn99Ww00')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /done/i }))
    await waitFor(() => expect(screen.queryByText('pxc_ROTATEDSECRET')).not.toBeInTheDocument())
  })

  it('cancelling the rotation calls nothing', async () => {
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: enTokens.rotate }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: enTokens.dialog.cancel }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith('/api/v1/settings/api-tokens/tok-1/rotate', expect.anything())
  })

  it.each([[403, 'rotateForbidden'], [500, 'rotateError']] as const)('explains a refused rotation (%i) and shows no secret', async (status, key) => {
    rotateStatus = status
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: enTokens.rotate }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: enTokens.rotate }))
    expect(await screen.findByText(enTokens[key])).toBeInTheDocument()
    expect(screen.queryByText('pxc_ROTATEDSECRET')).not.toBeInTheDocument()
  })

  it('says a service account token keeps acting as its account when rotated', async () => {
    tokensFixture = [{ ...TOKEN_ROW, serviceAccountId: 'sa-1', serviceAccount: { name: 'ci' } }]
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Ab12Cd34')
    await userEvent.click(screen.getByRole('button', { name: enTokens.rotate }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(enTokens.serviceAccounts.rotateTokenConfirm)).toBeInTheDocument()
    expect(within(dialog).queryByText(enTokens.rotateConfirm)).toBeNull()
  })

  describe('editing the rights of a token (roadmap#284)', () => {
    const level = (dialog: HTMLElement, domain: string, name: 'none' | 'read' | 'write') =>
      within(within(dialog).getByRole('group', { name: enTokens.dialog.domains[domain] })).getByRole('button', { name: enTokens.dialog.access[name] })

    async function openEdit() {
      renderWithProviders(<ApiTokensTab />)
      await screen.findByText('pxc_Ab12Cd34')
      await userEvent.click(screen.getByRole('button', { name: enTokens.edit }))
      return screen.findByRole('dialog')
    }
    const save = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: enTokens.dialog.save })

    it('starts from the rights the token has now, saves the new list and reloads', async () => {
      const dialog = await openEdit()
      await waitFor(() => expect(level(dialog, 'mcp', 'read')).toHaveAttribute('aria-pressed', 'true'))
      expect(save(dialog)).toBeDisabled()
      expect(within(dialog).getByRole('status')).toBeInTheDocument()
      expect(level(dialog, 'storage', 'read')).toBeDisabled()

      await userEvent.click(level(dialog, 'nodes', 'read'))
      expect(within(dialog).queryByRole('status')).toBeNull()
      await userEvent.click(save(dialog))
      expect(await screen.findByText(enTokens.editSuccess)).toBeInTheDocument()
      const patch = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PATCH')!
      expect(patch[0]).toBe('/api/v1/settings/api-tokens/tok-1')
      const sent = JSON.parse(patch[1]!.body as string)
      expect(sent.scopes.sort()).toEqual(['mcp:use', 'nodes:read'])
      expect(sent.previous).toEqual(['mcp:use'])
      expect(await screen.findByText('nodes:read')).toBeInTheDocument()
    })

    it('never saves a token without any right', async () => {
      const dialog = await openEdit()
      await waitFor(() => expect(level(dialog, 'mcp', 'read')).toBeEnabled())
      await userEvent.click(level(dialog, 'mcp', 'none'))
      expect(save(dialog)).toBeDisabled()
    })

    it('shows why the server refused, and keeps the selection', async () => {
      editStatus = 400
      const dialog = await openEdit()
      await waitFor(() => expect(level(dialog, 'vms', 'write')).toBeEnabled())
      await userEvent.click(level(dialog, 'vms', 'write'))
      await userEvent.click(save(dialog))
      expect(await within(dialog).findByText('The creator does not hold it : vms:power')).toBeInTheDocument()
      expect(level(dialog, 'vms', 'write')).toHaveAttribute('aria-pressed', 'true')
    })

    it('changes nothing when the rights cannot be checked', async () => {
      editAnswer = { error: 'boom' }
      const dialog = await openEdit()
      expect(await within(dialog).findByText(enTokens.editHint)).toBeInTheDocument()
      await waitFor(() => expect(level(dialog, 'vms', 'read')).toBeDisabled())
      expect(save(dialog)).toBeDisabled()
    })

    it('is not offered on a legacy revoked row', async () => {
      tokensFixture = [LEGACY_REVOKED_TOKEN_ROW]
      renderWithProviders(<ApiTokensTab />)
      await screen.findByText('pxc_Rr77Vv66')
      expect(screen.queryByRole('button', { name: enTokens.edit })).not.toBeInTheDocument()
    })
  })

  it('offers no rotation on a legacy revoked row', async () => {
    tokensFixture = [LEGACY_REVOKED_TOKEN_ROW]
    renderWithProviders(<ApiTokensTab />)
    await screen.findByText('pxc_Rr77Vv66')
    expect(screen.queryByRole('button', { name: enTokens.rotate })).not.toBeInTheDocument()
  })
})

describe('ApiTokensTab in a customer tenant the provider keeps closed (#1404)', () => {
  it('says so once, translated, instead of two load errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: "The provider manages this tenant's service accounts and API tokens" }), { status: 403 },
    )))
    renderWithProviders(<ApiTokensTab />)
    expect(await screen.findByText(enTokens.selfServiceClosed)).toBeInTheDocument()
    expect(screen.queryByText(enTokens.loadError)).toBeNull()
    expect(screen.queryByText(enTokens.serviceAccounts.title)).toBeNull()
  })
})
