/**
 * The OIDC connection form beyond the mapping grid: load and save failures,
 * the discovery test and its route / error messages, the proxy fields, the
 * tenant-connection mode (own role list, allowed domains, delete) and the
 * provider-only delegation switches.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, fireEvent } from '@/__tests__/setup/renderWithProviders'
import type { RoleWire } from '@/components/rbac/catalogueClient'

import OidcConfigTab, { roleStandsInMappingTenant } from './OidcConfigTab'

const ROLES: RoleWire[] = [
  { id: 'role_viewer', name: 'Viewer', is_system: true },
  { id: 'role_custom', name: 'Custom', is_system: false },
]

interface FetchCall {
  url: string
  method: string
  body: Record<string, unknown> | null
}

type Handler = (call: FetchCall) => Response | Promise<Response>

let calls: FetchCall[] = []

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Routes every fetch of the form; `handlers` override per method + path. */
function mockFetch(config: Record<string, unknown>, handlers: Record<string, Handler> = {}) {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const call: FetchCall = {
        url: String(input),
        method,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
      }
      calls.push(call)
      const path = call.url.split('?')[0]
      const handler = handlers[`${method} ${path}`]
      if (handler) return handler(call)
      if (path === '/api/v1/rbac/roles') return json({ data: ROLES })
      if (method === 'PUT') return json({ success: true })
      return json({ data: config })
    }),
  )
}

const baseConfig = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  provider_name: 'Keycloak',
  issuer_url: 'https://idp.example.com',
  client_id: 'proxcenter',
  scopes: 'openid profile email',
  claim_email: 'email',
  claim_name: 'name',
  claim_groups: 'groups',
  auto_provision: true,
  default_role: 'viewer',
  show_local_login: true,
  force_sso_redirect: false,
  hasClientSecret: false,
  app_origin: 'https://pxc.example.com',
  tenants: [{ id: 'default', name: 'Provider' }],
  vdcs: [],
  group_role_mapping: '[]',
  ...over,
})

const lastCall = (method: string) => calls.filter(c => c.method === method).at(-1)

const saveButton = () => screen.getByRole('button', { name: /^save$/i })
const testButton = () => screen.getByRole('button', { name: /test discovery/i })

/** The MUI Select comboboxes that currently show `shown`. */
const comboboxesShowing = (shown: string) => screen.getAllByRole('combobox').filter(el => el.textContent === shown)

const comboboxShowing = (shown: string) => {
  const found = comboboxesShowing(shown)
  expect(found).toHaveLength(1)
  return found[0]
}

/** Picks `option` in a MUI Select combobox. */
async function pickOption(combobox: HTMLElement, option: string) {
  fireEvent.mouseDown(combobox)
  const listbox = await screen.findByRole('listbox')
  fireEvent.click(within(listbox).getByText(option))
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('roleStandsInMappingTenant', () => {
  it('keeps only tenant and service desk roles for the all-published-tenants row', () => {
    expect(roleStandsInMappingTenant({ id: 'r1', name: 'T', is_system: false, audience: 'tenant' }, '*')).toBe(true)
    expect(roleStandsInMappingTenant({ id: 'r2', name: 'S', is_system: false, audience: 'service_desk' }, '*')).toBe(true)
    expect(roleStandsInMappingTenant({ id: 'r3', name: 'P', is_system: false, audience: 'provider' }, '*')).toBe(false)
  })

  it('refuses a provider-only system role in a customer tenant', () => {
    expect(roleStandsInMappingTenant({ id: 'role_operator', name: 'Operator', is_system: true }, 't_acme')).toBe(false)
    expect(roleStandsInMappingTenant({ id: 'role_operator', name: 'Operator', is_system: true }, 'default')).toBe(true)
  })
})

describe('OidcConfigTab: loading', () => {
  it('shows the error the route answers when the config cannot be read', async () => {
    mockFetch({}, { 'GET /api/v1/auth/oidc': () => json({ error: 'Forbidden here' }, 403) })
    renderWithProviders(<OidcConfigTab />)

    expect(await screen.findByText('Forbidden here')).not.toBeNull()
  })

  it('falls back to the generic load error on a non-JSON failure', async () => {
    mockFetch({}, { 'GET /api/v1/auth/oidc': () => new Response('<html>', { status: 500 }) })
    renderWithProviders(<OidcConfigTab />)

    expect(await screen.findByText('Error loading OIDC configuration')).not.toBeNull()
  })

  it('shows the load error when the request itself fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockFetch({}, {
      'GET /api/v1/auth/oidc': () => {
        throw new Error('network down')
      },
    })
    renderWithProviders(<OidcConfigTab />)

    expect(await screen.findByText('Error loading OIDC configuration')).not.toBeNull()
  })

  it('starts with no mapping row when the stored mapping is not JSON', async () => {
    mockFetch(baseConfig({ group_role_mapping: '{not json' }))
    renderWithProviders(<OidcConfigTab />)

    await screen.findByText('Add mapping')
    expect(screen.queryByLabelText('IdP Group')).toBeNull()
  })

  it('keeps a form without roles when the role list cannot be read', async () => {
    mockFetch(baseConfig(), {
      'GET /api/v1/rbac/roles': () => {
        throw new Error('no roles')
      },
    })
    renderWithProviders(<OidcConfigTab />)

    expect(await screen.findByText('Add mapping')).not.toBeNull()
  })

  it('renders a bare configuration with the provider defaults', async () => {
    mockFetch(
      { enabled: true, issuer_url: 'https://idp.example.com', group_mapping_strategy: '' },
      { 'GET /api/v1/rbac/roles': () => json({}) },
    )
    renderWithProviders(<OidcConfigTab />)

    expect(await screen.findByText(/^Redirect \/ callback URL : \/api\/auth\/callback\/oidc$/)).not.toBeNull()
    expect(comboboxesShowing('Keep the first matching role')).toHaveLength(1)
    expect(screen.queryByLabelText('IdP Group')).toBeNull()

    fireEvent.click(saveButton())
    await screen.findByText('OIDC configuration saved successfully')
    expect(lastCall('PUT')?.body?.group_mapping_strategy).toBe('first_match')
  })

  it('keeps the form defaults when nothing is stored yet', async () => {
    mockFetch({}, {
      'GET /api/v1/auth/oidc': () => json({ data: null }),
      'GET /api/v1/rbac/roles': () => json({ error: 'nope' }, 403),
    })
    renderWithProviders(<OidcConfigTab />)

    expect(((await screen.findByLabelText('Provider name')) as HTMLInputElement).value).toBe('SSO')
  })

  it('reads a stored entry without group or tenant as an empty provider row', async () => {
    mockFetch(baseConfig({ group_role_mapping: JSON.stringify([{ role: 'viewer' }]) }))
    renderWithProviders(<OidcConfigTab />)

    const group = (await screen.findByLabelText('IdP Group')) as HTMLInputElement
    expect(group.value).toBe('')
    fireEvent.click(saveButton())

    await screen.findByText('OIDC configuration saved successfully')
    expect(lastCall('PUT')?.body?.group_role_mapping).toBe('[]')
  })

  it('reloads the stored configuration on Reset', async () => {
    mockFetch(baseConfig())
    renderWithProviders(<OidcConfigTab />)

    const name = await screen.findByLabelText('Provider name')
    fireEvent.change(name, { target: { value: 'Edited' } })
    fireEvent.click(screen.getByRole('button', { name: /reset/i }))

    expect(await screen.findByDisplayValue('Keycloak')).not.toBeNull()
  })
})

describe('OidcConfigTab: saving', () => {
  it('refuses to require a mapped group while the mapping is empty', async () => {
    mockFetch(baseConfig({ require_group: true }))
    renderWithProviders(<OidcConfigTab />)

    await screen.findByText('Not used while a mapped group is required')
    fireEvent.click(saveButton())

    expect(await screen.findByText('Add at least one group mapping row before requiring a mapped group.')).not.toBeNull()
    expect(lastCall('PUT')).toBeUndefined()
  })

  it('shows the error the route answers on a refused save', async () => {
    mockFetch(baseConfig(), { 'PUT /api/v1/auth/oidc': () => json({ error: 'Issuer unreachable' }, 400) })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(saveButton())

    expect(await screen.findByText('Issuer unreachable')).not.toBeNull()
  })

  it('falls back to the generic save error when the route gives no reason', async () => {
    mockFetch(baseConfig(), { 'PUT /api/v1/auth/oidc': () => json({}, 500) })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(saveButton())

    expect(await screen.findByText('Error saving OIDC configuration')).not.toBeNull()
  })

  it('shows the save error when the request fails', async () => {
    mockFetch(baseConfig(), {
      'PUT /api/v1/auth/oidc': () => {
        throw new Error('network down')
      },
    })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(saveButton())

    expect(await screen.findByText('Error saving OIDC configuration')).not.toBeNull()
  })

  it('sends every edited field, then keeps the secrets as stored ones', async () => {
    mockFetch(baseConfig())
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    const edits: Array<[string, string]> = [
      ['Provider name', 'Entra'],
      ['Issuer URL', 'https://login.example.com'],
      ['Client ID', 'pxc'],
      ['Client Secret', 's3cret'],
      ['Scopes', 'openid'],
      ['Authorization URL', 'https://login.example.com/authorize'],
      ['Token URL', 'https://login.example.com/token'],
      ['Userinfo URL', 'https://login.example.com/userinfo'],
      ['Proxy URL', 'http://proxy.example.com:3128'],
      ['Email claim', 'mail'],
      ['Name claim', 'display'],
      ['Groups claim', 'roles'],
    ]
    for (const [label, value] of edits) fireEvent.change(screen.getByLabelText(label), { target: { value } })
    fireEvent.change(screen.getByLabelText('Proxy username'), { target: { value: 'bob' } })
    fireEvent.change(screen.getByLabelText('Proxy password'), { target: { value: 'pw' } })
    fireEvent.change(screen.getByLabelText('Hosts reached directly'), { target: { value: '.corp.example.com' } })

    for (const label of [
      'Show local login',
      'Redirect to SSO automatically',
      'Auto-provision users',
      'Require a verified e-mail to link an existing account',
      'The provider only issues verified e-mails',
    ]) {
      fireEvent.click(screen.getByRole('switch', { name: new RegExp(label) }))
    }

    fireEvent.click(saveButton())

    expect(await screen.findByText('OIDC configuration saved successfully')).not.toBeNull()
    const body = lastCall('PUT')?.body
    expect(body?.provider_name).toBe('Entra')
    expect(body?.issuer_url).toBe('https://login.example.com')
    expect(body?.client_id).toBe('pxc')
    expect(body?.client_secret).toBe('s3cret')
    expect(body?.scopes).toBe('openid')
    expect(body?.authorization_url).toBe('https://login.example.com/authorize')
    expect(body?.token_url).toBe('https://login.example.com/token')
    expect(body?.userinfo_url).toBe('https://login.example.com/userinfo')
    expect(body?.proxy_url).toBe('http://proxy.example.com:3128')
    expect(body?.proxy_username).toBe('bob')
    expect(body?.proxy_password).toBe('pw')
    expect(body?.proxy_bypass).toBe('.corp.example.com')
    expect(body?.claim_email).toBe('mail')
    expect(body?.claim_name).toBe('display')
    expect(body?.claim_groups).toBe('roles')
    expect(body?.show_local_login).toBe(false)
    expect(body?.force_sso_redirect).toBe(true)
    expect(body?.auto_provision).toBe(false)
    expect(body?.require_verified_email).toBe(false)
    expect(body?.idp_verifies_email).toBe(true)
    expect(body?.default_role).toBe('role_viewer')
    expect(body?.group_mapping_strategy).toBe('first_match')
    expect(body).not.toHaveProperty('allowed_domains')

    // Both secrets are now stored: the fields empty out and say so.
    await waitFor(() => expect(screen.getByText('Leave empty to keep current secret')).not.toBeNull())
    expect(screen.getByText('Leave empty to keep the current password')).not.toBeNull()
    expect((screen.getByLabelText('Client Secret') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Proxy password') as HTMLInputElement).value).toBe('')
  })

  it('forgets the stored proxy password once the proxy username is cleared', async () => {
    mockFetch(
      baseConfig({ proxy_url: 'http://proxy.example.com:3128', proxy_username: 'bob', hasProxyPassword: true }),
    )
    renderWithProviders(<OidcConfigTab />)

    await screen.findByText('Leave empty to keep the current password')
    fireEvent.change(screen.getByLabelText('Proxy username'), { target: { value: ' ' } })
    fireEvent.click(saveButton())

    await screen.findByText('OIDC configuration saved successfully')
    expect(screen.queryByText('Leave empty to keep the current password')).toBeNull()
  })

  it('keeps the stored proxy password when it is not retyped', async () => {
    mockFetch(
      baseConfig({ proxy_url: 'http://proxy.example.com:3128', proxy_username: 'bob', hasProxyPassword: true }),
    )
    renderWithProviders(<OidcConfigTab />)

    await screen.findByText('Leave empty to keep the current password')
    fireEvent.click(saveButton())

    await screen.findByText('OIDC configuration saved successfully')
    expect(screen.getByText('Leave empty to keep the current password')).not.toBeNull()
  })

  it('dismisses the success message', async () => {
    mockFetch(baseConfig())
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(saveButton())
    const alert = (await screen.findByText('OIDC configuration saved successfully')).closest('[role="alert"]')
    fireEvent.click(within(alert as HTMLElement).getByRole('button', { name: /close/i }))

    await waitFor(() => expect(screen.queryByText('OIDC configuration saved successfully')).toBeNull())
  })

  it('dismisses the error message', async () => {
    mockFetch({}, { 'GET /api/v1/auth/oidc': () => json({ error: 'Forbidden here' }, 403) })
    renderWithProviders(<OidcConfigTab />)

    const alert = (await screen.findByText('Forbidden here')).closest('[role="alert"]')
    fireEvent.click(within(alert as HTMLElement).getByRole('button', { name: /close/i }))

    await waitFor(() => expect(screen.queryByText('Forbidden here')).toBeNull())
  })

  it('saves the cumulative strategy and the default role picked in the form', async () => {
    mockFetch(baseConfig())
    renderWithProviders(<OidcConfigTab />)

    await screen.findByText('The topmost row the user matches wins, one role per tenant and vDC.')
    await pickOption(comboboxShowing('Keep the first matching role'), 'Combine every matching role')
    expect(
      screen.getByText('The user receives every role they match, and their permissions are the union of those roles.'),
    ).not.toBeNull()

    // The system role is labelled from the catalogue, the custom one by its name.
    await pickOption(comboboxShowing('Viewer'), 'Custom')

    fireEvent.click(saveButton())
    await screen.findByText('OIDC configuration saved successfully')
    expect(lastCall('PUT')?.body?.group_mapping_strategy).toBe('cumulative')
    expect(lastCall('PUT')?.body?.default_role).toBe('role_custom')
  })

  it('reveals the client secret and the proxy password on demand', async () => {
    mockFetch(baseConfig({ proxy_url: 'http://proxy.example.com:3128', proxy_username: 'bob' }))
    renderWithProviders(<OidcConfigTab />)

    const secret = (await screen.findByLabelText('Client Secret')) as HTMLInputElement
    const proxyPassword = screen.getByLabelText('Proxy password') as HTMLInputElement
    expect(secret.type).toBe('password')
    expect(proxyPassword.type).toBe('password')

    const eyes = () => document.querySelectorAll('i.ri-eye-line')
    fireEvent.click(eyes()[0].closest('button') as HTMLButtonElement)
    expect(secret.type).toBe('text')
    fireEvent.click(eyes()[0].closest('button') as HTMLButtonElement)
    expect(proxyPassword.type).toBe('text')
  })

  it('names the environment proxy used when the field is empty', async () => {
    mockFetch(baseConfig({ env_proxy: 'http://env-proxy:8080' }))
    renderWithProviders(<OidcConfigTab />)

    expect(
      await screen.findByText('Leave empty to use the proxy of the server environment (http://env-proxy:8080).'),
    ).not.toBeNull()
  })

  it('hides the proxy section when the form is mounted without it', async () => {
    mockFetch(baseConfig())
    renderWithProviders(<OidcConfigTab showProxy={false} />)

    await screen.findByLabelText('Provider name')
    expect(screen.queryByText('Outbound proxy')).toBeNull()
  })

  it('turns the whole form off with the main switch', async () => {
    mockFetch(baseConfig())
    renderWithProviders(<OidcConfigTab />)

    const name = await screen.findByLabelText('Provider name')
    fireEvent.click(screen.getByRole('switch', { name: /enable oidc/i }))

    expect((name as HTMLInputElement).disabled).toBe(true)
    expect((testButton() as HTMLButtonElement).disabled).toBe(true)
  })

  it('sends the require-group switch once a mapping row exists', async () => {
    mockFetch(
      baseConfig({ group_role_mapping: JSON.stringify([{ group: 'admins', tenant: 'default', role: 'role_viewer' }]) }),
    )
    renderWithProviders(<OidcConfigTab />)

    await screen.findByDisplayValue('admins')
    fireEvent.click(screen.getByRole('switch', { name: /require a mapped group/i }))
    fireEvent.click(saveButton())

    await screen.findByText('OIDC configuration saved successfully')
    expect(lastCall('PUT')?.body?.require_group).toBe(true)
  })
})

describe('OidcConfigTab: discovery test', () => {
  it('lists the discovered endpoints and the proxy it went through', async () => {
    mockFetch(baseConfig({ proxy_url: 'http://proxy:3128' }), {
      'POST /api/v1/auth/oidc/test': () =>
        json({
          success: true,
          via: 'proxy',
          proxy: 'http://proxy:3128',
          endpoints: {
            authorization_endpoint: 'https://idp.example.com/auth',
            token_endpoint: 'https://idp.example.com/token',
            userinfo_endpoint: 'https://idp.example.com/me',
          },
        }),
    })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(testButton())

    expect(await screen.findByText('OIDC discovery successful!')).not.toBeNull()
    expect(screen.getByText('https://idp.example.com/auth')).not.toBeNull()
    expect(screen.getByText('https://idp.example.com/token')).not.toBeNull()
    expect(screen.getByText('https://idp.example.com/me')).not.toBeNull()
    expect(screen.getByText('Reached through the proxy http://proxy:3128')).not.toBeNull()
    expect(lastCall('POST')?.body?.proxy_url).toBe('http://proxy:3128')
  })

  it('shows the message of a success without endpoints', async () => {
    mockFetch(baseConfig(), {
      'POST /api/v1/auth/oidc/test': () => json({ success: true, message: 'Looks fine', via: 'direct' }),
    })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(testButton())

    expect(await screen.findByText('Looks fine')).not.toBeNull()
    expect(screen.getByText('Reached directly, without a proxy')).not.toBeNull()
  })

  it('suggests the proxy when a direct attempt cannot resolve the issuer', async () => {
    mockFetch(baseConfig(), {
      'POST /api/v1/auth/oidc/test': () =>
        json({ success: false, via: 'direct', error_code: 'dns', error_host: 'idp.example.com' }, 502),
    })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(testButton())

    expect(
      await screen.findByText(
        'Cannot resolve idp.example.com from the ProxCenter server. If this server reaches the Internet through an HTTP proxy, set it under Outbound proxy.',
      ),
    ).not.toBeNull()
  })

  it('builds the proxy refusal from its status', async () => {
    mockFetch(baseConfig(), {
      'POST /api/v1/auth/oidc/test': () =>
        json({ success: false, via: 'proxy', proxy: 'http://p:1', error_code: 'proxy_refused', error_status: 403 }, 502),
    })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(testButton())

    expect(
      await screen.findByText('The proxy refused the connection to the identity provider (HTTP 403).'),
    ).not.toBeNull()
  })

  it('falls back to the route error for an unclassified failure', async () => {
    mockFetch(baseConfig(), {
      'POST /api/v1/auth/oidc/test': () => json({ success: false, error_code: 'other', error: 'Bad document' }, 502),
    })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(testButton())

    expect(await screen.findByText('Bad document')).not.toBeNull()
  })

  it('falls back to the generic failure when the route says nothing', async () => {
    mockFetch(baseConfig(), { 'POST /api/v1/auth/oidc/test': () => json({}, 502) })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(testButton())

    const message = await screen.findByText('Discovery test failed')
    const alert = message.closest('[role="alert"]') as HTMLElement
    fireEvent.click(within(alert).getByRole('button', { name: /close/i }))
    await waitFor(() => expect(screen.queryByText('Discovery test failed')).toBeNull())
  })

  it('reports a test request that fails outright', async () => {
    mockFetch(baseConfig(), {
      'POST /api/v1/auth/oidc/test': () => {
        throw new Error('network down')
      },
    })
    renderWithProviders(<OidcConfigTab />)

    await screen.findByLabelText('Provider name')
    fireEvent.click(testButton())

    expect(await screen.findByText('Error saving OIDC configuration')).not.toBeNull()
  })
})

describe('OidcConfigTab: mapping rows', () => {
  const TENANTS = [
    { id: 'default', name: 'Provider' },
    { id: 't_acme', name: 'Acme' },
  ]
  const VDCS = [{ id: 'vdc_prod', tenantId: 't_acme', name: 'Acme Prod' }]

  it('adds, edits, reorders and removes rows', async () => {
    mockFetch(
      baseConfig({
        group_role_mapping: JSON.stringify([{ group: 'first', tenant: 'default', role: 'role_viewer' }]),
      }),
    )
    renderWithProviders(<OidcConfigTab />)

    await screen.findByDisplayValue('first')
    fireEvent.click(screen.getByRole('button', { name: /add mapping/i }))
    const groups = screen.getAllByLabelText('IdP Group')
    expect(groups).toHaveLength(2)
    fireEvent.change(groups[1], { target: { value: 'second' } })

    fireEvent.click(screen.getAllByRole('button', { name: 'Move up' })[1])
    expect(screen.getAllByLabelText('IdP Group').map(el => (el as HTMLInputElement).value)).toEqual(['second', 'first'])

    const roleBoxes = comboboxesShowing('Viewer')
    await pickOption(roleBoxes.at(-1) as HTMLElement, 'Custom')

    const deleteButtons = document.querySelectorAll('i.ri-delete-bin-line')
    fireEvent.click(deleteButtons[0].closest('button') as HTMLButtonElement)
    expect(screen.getAllByLabelText('IdP Group')).toHaveLength(1)

    fireEvent.click(saveButton())
    await screen.findByText('OIDC configuration saved successfully')
    expect(JSON.parse(String(lastCall('PUT')?.body?.group_role_mapping))).toEqual([
      { group: 'first', tenant: 'default', vdc: '', role: 'role_custom' },
    ])
  })

  it('clears the vDC when the row moves to another tenant', async () => {
    mockFetch(
      baseConfig({
        tenants: TENANTS,
        vdcs: VDCS,
        group_role_mapping: JSON.stringify([{ group: 'ops', tenantId: 't_acme', vdcId: 'vdc_prod', role: 'role_viewer' }]),
      }),
    )
    renderWithProviders(<OidcConfigTab />)

    await screen.findByDisplayValue('ops')
    await pickOption(comboboxShowing('Acme Prod'), 'Whole tenant')
    await pickOption(comboboxShowing('Whole tenant'), 'Acme Prod')
    await pickOption(comboboxShowing('Acme'), 'All published tenants')

    fireEvent.click(saveButton())
    await screen.findByText('OIDC configuration saved successfully')
    expect(JSON.parse(String(lastCall('PUT')?.body?.group_role_mapping))).toEqual([
      { group: 'ops', tenant: '*', vdc: '', role: 'role_viewer' },
    ])
  })

  it('keeps a deleted tenant and vDC visible as their ids', async () => {
    mockFetch(
      baseConfig({
        tenants: TENANTS,
        vdcs: VDCS,
        group_role_mapping: JSON.stringify([{ group: 'ops', tenant: 't_gone', vdc: 'vdc_gone', role: 'role_viewer' }]),
      }),
    )
    renderWithProviders(<OidcConfigTab />)

    await screen.findByDisplayValue('ops')
    expect(comboboxesShowing('t_gone')).toHaveLength(1)
    expect(comboboxesShowing('vdc_gone')).toHaveLength(1)
  })
})

describe('OidcConfigTab: tenant connection', () => {
  const tenantConfig = (over: Record<string, unknown> = {}) =>
    baseConfig({
      tenants: [{ id: 't_acme', name: 'Acme' }],
      vdcs: [{ id: 'vdc_prod', tenantId: 't_acme', name: 'Acme Prod' }],
      roles: [{ id: 'role_tenant_viewer', name: 'Tenant Viewer', is_system: false, audience: 'tenant' }],
      callback_url: 'https://pxc.example.com/api/auth/callback/oidc-t_acme',
      login_url: 'https://pxc.example.com/login/acme',
      allowed_domains: ['acme.example'],
      default_role: '',
      ...over,
    })

  const API = '/api/v1/tenants/t_acme/oidc'

  it('edits the tenant IdP with its own roles, URLs and domains', async () => {
    const onBack = vi.fn()
    mockFetch(tenantConfig())
    renderWithProviders(
      <OidcConfigTab mode='tenant' apiBase={API} title='Identity provider of Acme' onBack={onBack} onDeleted={vi.fn()} />,
    )

    expect(await screen.findByText('Identity provider of Acme')).not.toBeNull()
    expect(screen.getAllByText(/oidc-t_acme$/)).toHaveLength(1)
    expect(screen.getByText(/^Tenant login URL : https:\/\/pxc\.example\.com\/login\/acme$/)).not.toBeNull()
    // The roles come with the config: the RBAC route is never asked.
    expect(calls.some(c => c.url === '/api/v1/rbac/roles')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Back to the tenant list' }))
    expect(onBack).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByLabelText('Allowed e-mail domains'), { target: { value: 'acme.example, acme.fr' } })
    fireEvent.click(screen.getByRole('button', { name: /add mapping/i }))
    fireEvent.change(screen.getByLabelText('IdP Group'), { target: { value: 'acme-ops' } })
    fireEvent.click(saveButton())

    await screen.findByText('OIDC configuration saved successfully')
    const body = lastCall('PUT')?.body
    expect(body?.allowed_domains).toBe('acme.example, acme.fr')
    expect(body?.default_role).toBe('role_tenant_viewer')
    expect(lastCall('PUT')?.url).toBe(API)
    expect(JSON.parse(String(body?.group_role_mapping))).toEqual([
      { group: 'acme-ops', tenant: 't_acme', vdc: '', role: 'role_tenant_viewer' },
    ])
  })

  it('locks the allowed domains the provider set', async () => {
    mockFetch(tenantConfig())
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} domainsLocked />)

    const domains = (await screen.findByLabelText('Allowed e-mail domains')) as HTMLInputElement
    expect(domains.disabled).toBe(true)
    expect(screen.getByText('Set by your provider: only these domains can sign in through this identity provider.')).not.toBeNull()
  })

  it('adds a row in no tenant when the tenant list is empty', async () => {
    mockFetch(tenantConfig({ tenants: [], vdcs: [] }))
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} />)

    await screen.findByLabelText('Allowed e-mail domains')
    fireEvent.click(screen.getByRole('button', { name: /add mapping/i }))
    fireEvent.change(screen.getByLabelText('IdP Group'), { target: { value: 'g' } })
    fireEvent.click(saveButton())

    await screen.findByText('OIDC configuration saved successfully')
    expect(JSON.parse(String(lastCall('PUT')?.body?.group_role_mapping))).toEqual([
      { group: 'g', tenant: 'default', vdc: '', role: 'role_tenant_viewer' },
    ])
  })

  it('deletes the connection after confirmation', async () => {
    const onDeleted = vi.fn()
    mockFetch(tenantConfig(), { [`DELETE ${API}`]: () => json({ success: true }) })
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} onDeleted={onDeleted} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete the connection' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete the connection' }))

    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('keeps the dialog closed on cancel', async () => {
    mockFetch(tenantConfig())
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} onDeleted={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete the connection' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(lastCall('DELETE')).toBeUndefined()
  })

  it('closes the confirmation with Escape', async () => {
    mockFetch(tenantConfig())
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} onDeleted={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete the connection' }))
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows the reason of a refused delete', async () => {
    mockFetch(tenantConfig(), { [`DELETE ${API}`]: () => json({ error: 'Still in use' }, 409) })
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} onDeleted={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete the connection' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete the connection' }))

    expect(await screen.findByText('Still in use')).not.toBeNull()
  })

  it('falls back to the generic delete error', async () => {
    mockFetch(tenantConfig(), { [`DELETE ${API}`]: () => new Response('', { status: 500 }) })
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} onDeleted={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete the connection' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete the connection' }))

    expect(await screen.findByText('The connection could not be deleted')).not.toBeNull()
  })

  it('reports a delete request that fails outright', async () => {
    mockFetch(tenantConfig(), {
      [`DELETE ${API}`]: () => {
        throw new Error('network down')
      },
    })
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} onDeleted={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete the connection' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete the connection' }))

    expect(await screen.findByText('The connection could not be deleted')).not.toBeNull()
  })

  it('offers no delete for a connection not configured yet', async () => {
    mockFetch(tenantConfig({ configured: false }))
    renderWithProviders(<OidcConfigTab mode='tenant' apiBase={API} onDeleted={vi.fn()} />)

    await screen.findByLabelText('Allowed e-mail domains')
    expect(screen.queryByRole('button', { name: 'Delete the connection' })).toBeNull()
  })
})

describe('OidcConfigTab: delegation switches', () => {
  it('sends self-service and disables the trusted endpoints while it is on', async () => {
    mockFetch(baseConfig())
    renderWithProviders(<OidcConfigTab canDelegate />)

    const trusted = (await screen.findByRole('switch', { name: /trust this identity provider/i })) as HTMLInputElement
    fireEvent.click(trusted)
    expect(trusted.checked).toBe(true)

    fireEvent.click(screen.getByRole('switch', { name: /let this tenant manage/i }))
    expect(trusted.checked).toBe(false)
    expect(trusted.disabled).toBe(true)

    fireEvent.click(saveButton())
    await screen.findByText('OIDC configuration saved successfully')
    expect(lastCall('PUT')?.body?.self_service).toBe(true)
    expect(lastCall('PUT')?.body?.trusted_endpoints).toBe(true)
  })
})

describe('OidcConfigTab: scoped and pattern rows (roadmap#59)', () => {
  const PER_VM = { group: 'vm-*', tenant: 'default', vdc: '', role: 'role_viewer', pattern: true, scope: 'tag', target: '*' }
  const savedRows = async () => {
    fireEvent.click(saveButton())
    await screen.findByText('OIDC configuration saved successfully')
    return JSON.parse(String(lastCall('PUT')?.body?.group_role_mapping))
  }

  it('sends a saved scoped row back unchanged', async () => {
    mockFetch(baseConfig({ group_role_mapping: JSON.stringify([PER_VM]) }))
    renderWithProviders(<OidcConfigTab />)
    await screen.findByDisplayValue('vm-*')
    expect(await savedRows()).toEqual([PER_VM])
  })

  it('narrows a row to a connection picked from the inventory', async () => {
    mockFetch(baseConfig({ group_role_mapping: JSON.stringify([{ group: 'ops', tenant: 'default', vdc: '', role: 'role_viewer' }]) }), {
      'GET /api/v1/inventory': () => json({ data: { clusters: [{ id: 'c1', name: 'Lab', nodes: [] }] } }),
    })
    renderWithProviders(<OidcConfigTab />)
    await screen.findByDisplayValue('ops')
    await pickOption(comboboxShowing('Inherited from role'), 'Connection')
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Connection' }))
    fireEvent.click(within(await screen.findByRole('listbox')).getByText('Lab'))
    expect(await savedRows()).toEqual([{ group: 'ops', tenant: 'default', vdc: '', role: 'role_viewer', scope: 'connection', target: 'c1' }])
  })

  it('offers a customer tenant only the scopes named freely', async () => {
    mockFetch(baseConfig({
      tenants: [{ id: 'default', name: 'Provider' }, { id: 't1', name: 'Acme' }],
      group_role_mapping: JSON.stringify([{ group: 'ops', tenant: 't1', vdc: '', role: 'role_custom' }]),
    }))
    renderWithProviders(<OidcConfigTab />)
    await screen.findByDisplayValue('ops')
    fireEvent.mouseDown(comboboxShowing('Inherited from role'))
    const options = within(await screen.findByRole('listbox')).getAllByRole('option').map(o => o.textContent)
    expect(options).toEqual(['Inherited from role', 'Tag', 'Pool'])
  })
})
