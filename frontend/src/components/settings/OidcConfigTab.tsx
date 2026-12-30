'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'

import { secretRetypeText } from '@/lib/crypto/secretRetypeText'

import MappingOrderButtons from './MappingOrderButtons'
import { moveMappingRow } from '@/lib/settings/mappingOrder'
import MappingScopeFields, { MAPPING_FIELDS_SX, MAPPING_ROW_SX, useScopeInventory } from './MappingScopeFields'
import { ALL_PUBLISHED_TENANTS, FREE_TEXT_SCOPES, MAPPING_SCOPE_TYPES, pickRowExtras, type MappingRowExtras } from '@/lib/auth/groupMapping'
import { changeMappingRole, renameMappingGroup, roleTakesScope, savedExtras } from '@/lib/settings/mappingRows'
import { isRoleAvailableInTenant } from '@/lib/rbac/rolePublication'
import { toPublishable } from '@/components/rbac/catalogueClient'
import type { RoleWire } from '@/components/rbac/catalogueClient'

import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  IconButton,
  InputAdornment,
  InputLabel,
  MenuItem,
  Select,
  Switch,
  TextField,
  Typography,
} from '@mui/material'

// Mapping rows are a grid, not three content-sized boxes: without a fixed width
// each Select sizes itself on its own value ("Tenant Operator" vs "Viewer") and
// the columns stop lining up from one row to the next.
const SCOPE_FIELD_WIDTH = 162

// System roles that never go to a customer tenant (lib/rbac PROTECTED_ROLE_IDS
// + PROVIDER_ONLY_ROLE_IDS; the server refuses them in a tenant mapping).
const PROVIDER_ONLY_ROLES = new Set(['role_super_admin', 'role_provider_admin', 'role_operator', 'role_vm_admin', 'role_viewer', 'role_vm_user'])

/** Whether a role can be the target of a mapping row in `tenantId` (ui#1336). */
export function roleStandsInMappingTenant(role: RoleWire, tenantId: string | undefined): boolean {
  if (tenantId === ALL_PUBLISHED_TENANTS) return role.audience === 'service_desk' || role.audience === 'tenant'
  if (tenantId !== 'default' && PROVIDER_ONLY_ROLES.has(role.id)) return false
  return isRoleAvailableInTenant(toPublishable(role), tenantId)
}

// The form state of the OIDC route; self_service and trusted_endpoints are
// only in a tenant connection's payload.
interface OidcConfigForm {
  enabled: boolean
  provider_name: string
  issuer_url: string
  client_id: string
  client_secret: string
  scopes: string
  authorization_url: string
  token_url: string
  userinfo_url: string
  claim_email: string
  claim_name: string
  claim_groups: string
  auto_provision: boolean
  default_role: string
  show_local_login: boolean
  force_sso_redirect: boolean
  require_verified_email: boolean
  idp_verifies_email: boolean
  require_group: boolean
  group_role_mapping: string
  group_mapping_strategy: string
  proxy_url: string
  proxy_username: string
  proxy_password: string
  proxy_bypass: string
  self_service?: boolean
  trusted_endpoints?: boolean
}

interface OidcGroupMapping extends MappingRowExtras {
  group: string
  tenant: string
  vdc: string
  role: string
}

// A stored mapping entry: tenantId/vdcId are the older field names. A save
// drops the rows without a role, so a stored entry always has one, possibly
// in its legacy form ("viewer").
interface StoredMappingEntry extends MappingRowExtras {
  group?: string
  tenant?: string
  tenantId?: string
  vdc?: string
  vdcId?: string
  role: string
}

interface MappingTenant {
  id: string
  name: string
}

interface MappingVdc {
  id: string
  tenantId: string
  name: string
}

// The answer of the test route: the discovery endpoints, the route taken and,
// on a failure, a code with its values.
type OidcTestRoute = { via: 'proxy'; proxy: string } | { via?: 'direct' }

type OidcTestResponse = OidcTestRoute & {
  success?: boolean
  message?: string
  error?: string
  endpoints?: { authorization_endpoint?: string; token_endpoint?: string; userinfo_endpoint?: string } | null
  error_code?: string
  error_host?: string
  error_status?: number
}

interface OidcTestResult {
  success: boolean
  message: string
  endpoints?: OidcTestResponse['endpoints']
  route?: string | null
}

interface OidcConnectionFormProps {
  mode?: 'provider' | 'tenant'
  apiBase?: string
  testUrl?: string
  showProxy?: boolean
  title?: string | null
  onBack?: (() => void) | null
  onDeleted?: (() => void) | null
  canDelegate?: boolean
  domainsLocked?: boolean
}

/**
 * OIDC connection form. `provider` mode edits the provider IdP (the historical
 * single configuration); `tenant` mode edits one tenant's own IdP (issue #1289):
 * mapping locked to that tenant, tenant roles only, allowed domains instead of
 * the e-mail linking switches, which a tenant IdP never uses.
 */
export default function OidcConnectionForm({
  mode = 'provider',
  apiBase = '/api/v1/auth/oidc',
  testUrl = '/api/v1/auth/oidc/test',
  showProxy = true,
  title = null,
  onBack = null,
  onDeleted = null,
  canDelegate = false,
  domainsLocked = false,
}: OidcConnectionFormProps) {
  const t = useTranslations()
  const isTenant = mode === 'tenant'
  const defaultRoleId = isTenant ? 'role_tenant_viewer' : 'role_viewer'

  const [config, setConfig] = useState<OidcConfigForm>({
    enabled: false,
    provider_name: 'SSO',
    issuer_url: '',
    client_id: '',
    client_secret: '',
    scopes: 'openid profile email',
    authorization_url: '',
    token_url: '',
    userinfo_url: '',
    claim_email: 'email',
    claim_name: 'name',
    claim_groups: 'groups',
    auto_provision: true,
    default_role: defaultRoleId,
    show_local_login: true,
    force_sso_redirect: false,
    require_verified_email: true,
    idp_verifies_email: false,
    require_group: false,
    group_role_mapping: '[]',
    group_mapping_strategy: 'first_match',
    proxy_url: '',
    proxy_username: '',
    proxy_password: '',
    proxy_bypass: '',
  })

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [testResult, setTestResult] = useState<OidcTestResult | null>(null)
  const [showSecret, setShowSecret] = useState(false)
  const [hasClientSecret, setHasClientSecret] = useState(false)
  const [showProxyPassword, setShowProxyPassword] = useState(false)
  const [hasProxyPassword, setHasProxyPassword] = useState(false)
  // HTTPS_PROXY of the server, used when the proxy field is left empty.
  const [envProxy, setEnvProxy] = useState<string | null>(null)
  const [groupMappings, setGroupMappings] = useState<OidcGroupMapping[]>([])
  const [availableRoles, setAvailableRoles] = useState<RoleWire[]>([])
  // Tenant / vDC pickers are served by the OIDC config route itself: it gates on
  // ADMIN_SETTINGS like this tab, while /api/v1/tenants needs ADMIN_TENANTS.
  const [tenants, setTenants] = useState<MappingTenant[]>([])
  const [vdcs, setVdcs] = useState<MappingVdc[]>([])
  // Served by the route: it is the origin the server itself uses towards the
  // IdP, which is what the admin has to register.
  const [appOrigin, setAppOrigin] = useState('')
  // Tenant mode: the URLs served by the route (callback of oidc-<tenant>, /login/<slug>).
  const [tenantUrls, setTenantUrls] = useState({ callback: '', login: '' })
  const [allowedDomains, setAllowedDomains] = useState('')
  const [configured, setConfigured] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    void loadConfig()
  }, [])

  const loadConfig = async () => {
    try {
      setLoading(true)
      setError('')
      const res = await fetch(apiBase)

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}))
        setError(errData.error || t('oidc.loadError'))
        return
      }

      const data = await res.json()

      if (data.data) {
        // Normalize legacy role values (e.g. "viewer" -> "role_viewer")
        const normalizeRole = (r: string) => (r && !r.startsWith('role_') ? `role_${r}` : r)

        setConfig(prev => ({
          ...prev,
          ...data.data,
          client_secret: '',
          proxy_password: '',
          default_role: normalizeRole(data.data.default_role) || defaultRoleId,
        }))
        setTenantUrls({ callback: data.data.callback_url || '', login: data.data.login_url || '' })
        setAllowedDomains((data.data.allowed_domains || []).join(', '))
        setConfigured(data.data.configured !== false)
        setHasClientSecret(data.data.hasClientSecret || false)
        setHasProxyPassword(data.data.hasProxyPassword || false)
        setEnvProxy(data.data.env_proxy || null)

        setTenants(data.data.tenants || [])
        setVdcs(data.data.vdcs || [])
        setAppOrigin(data.data.app_origin || '')

        // Parse the group mapping. The route always answers the entry-list
        // shape, but a flat { group: role } object is still accepted so a stale
        // cached payload cannot wipe the mapping on the next save.
        try {
          const mapping: StoredMappingEntry[] | Record<string, string> = JSON.parse(data.data.group_role_mapping || '[]')
          const entries: OidcGroupMapping[] = Array.isArray(mapping)
            ? mapping.map(m => ({
                group: m.group || '',
                tenant: m.tenant || m.tenantId || 'default',
                vdc: m.vdc || m.vdcId || '',
                role: normalizeRole(m.role),
                ...pickRowExtras(m),
              }))
            : Object.entries(mapping).map(([group, role]) => ({
                group,
                tenant: 'default',
                vdc: '',
                role: normalizeRole(role),
              }))
          setGroupMappings(entries)
        } catch {
          setGroupMappings([])
        }
      }
      // A tenant connection serves its own role list: tenant roles only.
      if (Array.isArray(data.data?.roles)) {
        setAvailableRoles(data.data.roles)
        return
      }
      // Fetch available RBAC roles
      try {
        const rolesRes = await fetch('/api/v1/rbac/roles')
        if (rolesRes.ok) {
          const rolesData = await rolesRes.json()
          setAvailableRoles(rolesData.data || [])
        }
      } catch {}
    } catch (e) {
      console.error('Error loading OIDC config:', e)
      setError(t('oidc.loadError'))
    } finally {
      setLoading(false)
    }
  }

  const handleSave = async () => {
    setSaving(true)
    setError('')
    setSuccess('')
    setTestResult(null)

    try {
      // Build the group mapping entry list. Trim group names so a stray
      // leading/trailing space pasted from the IdP doesn't silently break
      // the mapping at login time. A half-filled row is dropped rather than
      // saved as a grant nobody asked for.
      const mapping: OidcGroupMapping[] = []
      groupMappings.forEach(({ group, tenant, vdc, role, ...extras }) => {
        const key = (group || '').trim()
        if (!key || !role) return
        mapping.push({ group: key, tenant: tenant || 'default', vdc: vdc || '', role, ...savedExtras(extras) })
      })

      // With no mapping row, requiring a mapped group would refuse everyone.
      if (config.require_group && mapping.length === 0) {
        setError(t('oidc.requireGroupNeedsMapping'))
        return
      }

      const res = await fetch(apiBase, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...config,
          group_role_mapping: JSON.stringify(mapping),
          group_mapping_strategy: config.group_mapping_strategy || 'first_match',
          ...(isTenant ? { allowed_domains: allowedDomains } : {}),
        }),
      })

      const data = await res.json()

      if (!res.ok) {
        setError(secretRetypeText(data, t) || data.error || t('oidc.saveError'))
        return
      }

      setSuccess(t('oidc.saveSuccess'))
      setConfigured(true)

      if (config.client_secret) {
        setHasClientSecret(true)
        setConfig(prev => ({ ...prev, client_secret: '' }))
      }

      // The route drops the proxy password with its username or URL.
      if (!config.proxy_url?.trim() || !config.proxy_username?.trim()) {
        setHasProxyPassword(false)
      } else if (config.proxy_password) {
        setHasProxyPassword(true)
      }
      setConfig(prev => ({ ...prev, proxy_password: '' }))
    } catch (e) {
      setError(t('oidc.saveError'))
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setError('')
    setSuccess('')
    setTestResult(null)

    try {
      const res = await fetch(testUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The proxy as typed, so it can be tried before it is saved.
        body: JSON.stringify({
          issuer_url: config.issuer_url,
          proxy_url: config.proxy_url,
          proxy_username: config.proxy_username,
          proxy_password: config.proxy_password,
          proxy_bypass: config.proxy_bypass,
        }),
      })

      const data = await res.json()
      const route = testRouteMessage(data)

      if (res.ok && data.success) {
        setTestResult({
          success: true,
          message: data.message || t('oidc.testSuccess'),
          endpoints: data.endpoints,
          route,
        })
      } else {
        setTestResult({
          success: false,
          message: secretRetypeText(data, t) || testErrorMessage(data) || data.error || data.message || t('oidc.testFailed'),
          endpoints: data.endpoints || null,
          route,
        })
      }
    } catch (e) {
      setTestResult({ success: false, message: t('oidc.saveError') })
    } finally {
      setTesting(false)
    }
  }

  const testRouteMessage = (data: OidcTestResponse) => {
    if (data.via === 'proxy') return t('oidc.testViaProxy', { proxy: data.proxy })
    if (data.via === 'direct') return t('oidc.testViaDirect')

    return null
  }

  // The route sends a code and the values; the sentence is built here.
  const testErrorMessage = (data: OidcTestResponse) => {
    const code = data.error_code === 'dns' && data.via === 'direct' ? 'dnsDirect' : data.error_code

    if (!code || code === 'other') return null

    return t(`oidc.testError.${code}`, { host: data.error_host || '', status: data.error_status ?? '' })
  }

  const addGroupMapping = () => {
    const tenant = isTenant ? tenants[0]?.id || '' : 'default'
    setGroupMappings([...groupMappings, { group: '', tenant, vdc: '', role: defaultRoleId }])
  }

  const removeGroupMapping = (index: number) => {
    setGroupMappings(groupMappings.filter((_, i) => i !== index))
  }

  // The rows are read from the top down at login time, so their order is part
  // of the configuration and has to be editable (issue #992).
  const moveGroupMapping = (index: number, delta: number) => {
    setGroupMappings(rows => moveMappingRow(rows, index, delta))
  }

  const updateGroupMapping = (index: number, field: 'group' | 'tenant' | 'vdc' | 'role', value: string) => {
    setGroupMappings(
      groupMappings.map((m, i) => {
        if (i !== index) return m
        // A vDC belongs to one tenant, so moving the row to another tenant
        // invalidates the current selection instead of silently keeping a vDC
        // the backend would then reject.
        // A scope goes with it: its target was picked in the other tenant.
        if (field === 'tenant') return { ...m, tenant: value, vdc: '', scope: undefined, target: undefined }
        if (field === 'vdc' && value) return { ...m, vdc: value, scope: undefined, target: undefined }
        if (field === 'group') return renameMappingGroup(m, value)
        if (field === 'role') return changeMappingRole(m, value)
        return { ...m, [field]: value }
      })
    )
  }

  const updateGroupScope = (index: number, scope: Pick<MappingRowExtras, 'scope' | 'target'>) => {
    setGroupMappings(rows => rows.map((m, i) => (i === index ? { ...m, ...scope } : m)))
  }
  // The inventory answers for the session's tenant: its names help the rows of
  // the provider tenant only, the others are typed.
  const inventory = useScopeInventory(!isTenant && groupMappings.some(m => m.scope && (m.tenant || 'default') === 'default'))

  // Nothing to choose on a single-tenant install with no vDC: keep the mapping
  // rows at their historical two fields rather than showing two inert pickers.
  // A tenant connection maps into its own tenant only: no tenant picker, the
  // vDC picker when the tenant has vDCs.
  const showScopePickers = tenants.length > 1 || vdcs.length > 0
  const showTenantPicker = showScopePickers && !isTenant
  const showVdcPicker = isTenant ? vdcs.length > 0 : showScopePickers

  const handleDelete = async () => {
    setDeleting(true)
    setError('')
    try {
      const res = await fetch(apiBase, { method: 'DELETE' })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setError(data.error || t('oidc.tenantConnections.deleteError'))
        return
      }
      setConfirmDelete(false)
      onDeleted?.()
    } catch {
      setError(t('oidc.tenantConnections.deleteError'))
    } finally {
      setDeleting(false)
    }
  }

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
        <CircularProgress />
      </Box>
    )
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      {/* Header */}
      <Box>
        {(onBack || title) && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
            {onBack && (
              <IconButton size='small' onClick={onBack} aria-label={t('oidc.tenantConnections.back')}>
                <i className='ri-arrow-left-line' />
              </IconButton>
            )}
            {title && <Typography variant='subtitle1' sx={{ fontWeight: 700 }}>{title}</Typography>}
          </Box>
        )}
        <Typography variant='body2' sx={{ opacity: 0.7, mb: 1 }}>
          {isTenant ? t('oidc.tenantConnections.formDescription') : t('oidc.description')}
        </Typography>
        <Alert severity='info' icon={<i className='ri-shield-keyhole-line' />}>
          {t('oidc.securityInfo')}
        </Alert>
      </Box>

      {/* Messages */}
      {error && <Alert severity='error' onClose={() => setError('')}>{error}</Alert>}
      {success && <Alert severity='success' onClose={() => setSuccess('')}>{success}</Alert>}
      {testResult && (
        <Alert
          severity={testResult.success ? 'success' : 'error'}
          onClose={() => setTestResult(null)}
          icon={testResult.success ? <i className='ri-check-line' /> : <i className='ri-error-warning-line' />}
        >
          <Typography variant='body2'>{testResult.message}</Typography>
          {testResult.endpoints && (
            <Box sx={{ mt: 1, '& code': { fontSize: '0.8rem', bgcolor: 'action.hover', px: 0.5, borderRadius: 0.5 } }}>
              {testResult.endpoints.authorization_endpoint && (
                <Typography variant='caption' sx={{ display: 'block' }}>Authorization: <code>{testResult.endpoints.authorization_endpoint}</code></Typography>
              )}
              {testResult.endpoints.token_endpoint && (
                <Typography variant='caption' sx={{ display: 'block' }}>Token: <code>{testResult.endpoints.token_endpoint}</code></Typography>
              )}
              {testResult.endpoints.userinfo_endpoint && (
                <Typography variant='caption' sx={{ display: 'block' }}>Userinfo: <code>{testResult.endpoints.userinfo_endpoint}</code></Typography>
              )}
            </Box>
          )}
          {testResult.route && (
            <Typography variant='caption' sx={{ display: 'block', mt: 1, opacity: 0.8 }}>
              {testResult.route}
            </Typography>
          )}
        </Alert>
      )}

      {/* Enable/Disable */}
      <Card variant='outlined'>
        <CardContent>
          <FormControlLabel
            control={
              <Switch
                checked={config.enabled}
                onChange={e => setConfig({ ...config, enabled: e.target.checked })}
              />
            }
            label={
              <Box>
                <Typography variant='body1' sx={{ fontWeight: 600 }}>
                  {t('oidc.enableOidc')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('oidc.enableOidcDesc')}
                </Typography>
              </Box>
            }
          />
          {/* Provider only: let this tenant's admins manage the connection
              themselves (issue #1289). Off by default. */}
          {canDelegate && (
            <FormControlLabel
              control={
                <Switch
                  checked={!!config.self_service}
                  onChange={e => setConfig({ ...config, self_service: e.target.checked })}
                />
              }
              label={
                <Box>
                  <Typography variant='body1' sx={{ fontWeight: 600 }}>
                    {t('oidc.tenantConnections.selfService')}
                  </Typography>
                  <Typography variant='body2' sx={{ opacity: 0.6 }}>
                    {t('oidc.tenantConnections.selfServiceDesc')}
                  </Typography>
                </Box>
              }
              sx={{ mt: 2, display: 'flex' }}
            />
          )}
          {/* Provider only: vouch for the addresses of an IdP it hosts itself.
              Off, they are checked at every sign-in; always checked while the
              tenant manages its IdP. */}
          {canDelegate && (
            <FormControlLabel
              control={
                <Switch
                  checked={!config.self_service && !!config.trusted_endpoints}
                  disabled={!!config.self_service}
                  onChange={e => setConfig({ ...config, trusted_endpoints: e.target.checked })}
                />
              }
              label={
                <Box>
                  <Typography variant='body1' sx={{ fontWeight: 600 }}>
                    {t('oidc.tenantConnections.trustedEndpoints')}
                  </Typography>
                  <Typography variant='body2' sx={{ opacity: 0.6 }}>
                    {t('oidc.tenantConnections.trustedEndpointsDesc')}
                  </Typography>
                </Box>
              }
              sx={{ mt: 2, display: 'flex' }}
            />
          )}
        </CardContent>
      </Card>

      {/* Provider Configuration */}
      <Card variant='outlined'>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-shield-keyhole-line' style={{ color: '#3b82f6' }} />
            {t('oidc.providerSection')}
          </Typography>

          <TextField
            fullWidth
            label={t('oidc.providerName')}
            value={config.provider_name}
            onChange={e => setConfig({ ...config, provider_name: e.target.value })}
            placeholder='Keycloak, Azure AD, Okta...'
            disabled={!config.enabled}
            helperText={t('oidc.providerNameHelper')}
            sx={{ mb: 2 }}
          />

          <TextField
            fullWidth
            label={t('oidc.issuerUrl')}
            value={config.issuer_url}
            onChange={e => setConfig({ ...config, issuer_url: e.target.value })}
            placeholder='https://idp.example.com/realms/myrealm'
            disabled={!config.enabled}
            helperText={t('oidc.issuerUrlHelper')}
            sx={{ mb: 2 }}
          />

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2, mb: 2 }}>
            <TextField
              fullWidth
              label={t('oidc.clientId')}
              value={config.client_id}
              onChange={e => setConfig({ ...config, client_id: e.target.value })}
              placeholder='proxcenter'
              disabled={!config.enabled}
              helperText={t('oidc.clientIdHelper')}
            />

            <TextField
              fullWidth
              label={t('oidc.clientSecret')}
              type={showSecret ? 'text' : 'password'}
              value={config.client_secret}
              onChange={e => setConfig({ ...config, client_secret: e.target.value })}
              disabled={!config.enabled}
              placeholder={hasClientSecret ? '••••••••' : ''}
              helperText={hasClientSecret ? t('oidc.clientSecretKeep') : t('oidc.clientSecretHelper')}
              slotProps={{ input: {
                endAdornment: (
                  <InputAdornment position='end'>
                    <IconButton size='small' onClick={() => setShowSecret(!showSecret)}>
                      <i className={showSecret ? 'ri-eye-off-line' : 'ri-eye-line'} />
                    </IconButton>
                  </InputAdornment>
                ),
              } }}
            />
          </Box>

          <TextField
            fullWidth
            label={t('oidc.scopes')}
            value={config.scopes}
            onChange={e => setConfig({ ...config, scopes: e.target.value })}
            placeholder='openid profile email'
            disabled={!config.enabled}
            helperText={t('oidc.scopesHelper')}
          />

          {/* The two URLs the admin has to declare on the IdP side. The callback
              one was always implicit; the post-logout one is a hard requirement
              since ProxCenter ends the IdP session on sign-out, and a provider
              rejects an unregistered one outright. */}
          <Alert severity='info' variant='outlined' sx={{ mt: 3 }}>
            <Typography variant='body2' sx={{ fontWeight: 600, mb: 1 }}>
              {t('oidc.registerUrlsTitle')}
            </Typography>
            <Typography variant='body2' sx={{ mb: 0.5 }}>
              {t('oidc.registerCallbackUrl')} : {isTenant ? tenantUrls.callback : `${appOrigin}/api/auth/callback/oidc`}
            </Typography>
            <Typography variant='body2'>
              {t('oidc.registerPostLogoutUrl')} : {isTenant ? tenantUrls.login : `${appOrigin}/login`}
            </Typography>
            {isTenant && (
              <Typography variant='body2' sx={{ mt: 0.5 }}>
                {t('oidc.tenantConnections.loginUrl')} : {tenantUrls.login}
              </Typography>
            )}
            <Typography variant='caption' sx={{ display: 'block', mt: 1, opacity: 0.75 }}>
              {t('oidc.registerPostLogoutHelp')}
            </Typography>
          </Alert>
        </CardContent>
      </Card>

      {/* Login Page Behavior */}
      <Card variant='outlined'>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-login-box-line' style={{ color: '#3b82f6' }} />
            {t('oidc.loginBehaviorSection')}
          </Typography>

          <FormControlLabel
            control={
              <Switch
                checked={config.show_local_login}
                onChange={e => setConfig({ ...config, show_local_login: e.target.checked })}
                disabled={!config.enabled}
              />
            }
            label={
              <Box>
                <Typography variant='body1' sx={{ fontWeight: 600 }}>
                  {t('oidc.showLocalLogin')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('oidc.showLocalLoginDesc')}
                </Typography>
              </Box>
            }
            sx={{ mb: 2, alignItems: 'flex-start' }}
          />

          <FormControlLabel
            control={
              <Switch
                checked={config.force_sso_redirect}
                onChange={e => setConfig({ ...config, force_sso_redirect: e.target.checked })}
                disabled={!config.enabled}
              />
            }
            label={
              <Box>
                <Typography variant='body1' sx={{ fontWeight: 600 }}>
                  {t('oidc.forceSsoRedirect')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('oidc.forceSsoRedirectDesc')}
                </Typography>
              </Box>
            }
            sx={{ alignItems: 'flex-start' }}
          />

          <Alert severity='info' sx={{ mt: 2 }} icon={<i className='ri-key-2-line' />}>
            {t('oidc.escapeHatchInfo')}
          </Alert>
        </CardContent>
      </Card>

      {/* Advanced Endpoints (collapsed) */}
      <Accordion variant='outlined' disabled={!config.enabled}>
        <AccordionSummary expandIcon={<i className='ri-arrow-down-s-line' />}>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-settings-3-line' style={{ color: '#f59e0b' }} />
            {t('oidc.advancedSection')}
          </Typography>
        </AccordionSummary>
        <AccordionDetails>
          <Typography variant='body2' sx={{ opacity: 0.6, mb: 2 }}>
            {t('oidc.advancedDesc')}
          </Typography>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <TextField
              fullWidth
              label={t('oidc.authorizationUrl')}
              value={config.authorization_url}
              onChange={e => setConfig({ ...config, authorization_url: e.target.value })}
              placeholder='https://idp.example.com/authorize'
              disabled={!config.enabled}
            />
            <TextField
              fullWidth
              label={t('oidc.tokenUrl')}
              value={config.token_url}
              onChange={e => setConfig({ ...config, token_url: e.target.value })}
              placeholder='https://idp.example.com/token'
              disabled={!config.enabled}
            />
            <TextField
              fullWidth
              label={t('oidc.userinfoUrl')}
              value={config.userinfo_url}
              onChange={e => setConfig({ ...config, userinfo_url: e.target.value })}
              placeholder='https://idp.example.com/userinfo'
              disabled={!config.enabled}
            />
          </Box>
        </AccordionDetails>
      </Accordion>

      {/* Outbound proxy towards the IdP (collapsed unless one is set) */}
      {showProxy && (
      <Accordion variant='outlined' disabled={!config.enabled} defaultExpanded={!!config.proxy_url}>
        <AccordionSummary expandIcon={<i className='ri-arrow-down-s-line' />}>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-route-line' style={{ color: '#0ea5e9' }} />
            {t('oidc.proxySection')}
          </Typography>
        </AccordionSummary>
        <AccordionDetails>
          <Typography variant='body2' sx={{ opacity: 0.6, mb: 2 }}>
            {t('oidc.proxyDesc')}
          </Typography>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <TextField
              fullWidth
              label={t('oidc.proxyUrl')}
              value={config.proxy_url}
              onChange={e => setConfig({ ...config, proxy_url: e.target.value })}
              placeholder='http://proxy.example.com:3128'
              disabled={!config.enabled}
              helperText={envProxy ? t('oidc.proxyUrlHelperEnv', { proxy: envProxy }) : t('oidc.proxyUrlHelper')}
            />
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
              <TextField
                fullWidth
                label={t('oidc.proxyUsername')}
                value={config.proxy_username}
                onChange={e => setConfig({ ...config, proxy_username: e.target.value })}
                disabled={!config.enabled || !config.proxy_url}
                helperText={t('oidc.proxyUsernameHelper')}
                autoComplete='off'
              />
              <TextField
                fullWidth
                label={t('oidc.proxyPassword')}
                type={showProxyPassword ? 'text' : 'password'}
                value={config.proxy_password}
                onChange={e => setConfig({ ...config, proxy_password: e.target.value })}
                disabled={!config.enabled || !config.proxy_url || !config.proxy_username}
                placeholder={hasProxyPassword ? '••••••••' : ''}
                helperText={hasProxyPassword ? t('oidc.proxyPasswordKeep') : ' '}
                autoComplete='new-password'
                slotProps={{ input: {
                  endAdornment: (
                    <InputAdornment position='end'>
                      <IconButton size='small' onClick={() => setShowProxyPassword(!showProxyPassword)}>
                        <i className={showProxyPassword ? 'ri-eye-off-line' : 'ri-eye-line'} />
                      </IconButton>
                    </InputAdornment>
                  ),
                } }}
              />
            </Box>
            <TextField
              fullWidth
              label={t('oidc.proxyBypass')}
              value={config.proxy_bypass}
              onChange={e => setConfig({ ...config, proxy_bypass: e.target.value })}
              placeholder='idp.corp.example.com, .corp.example.com'
              disabled={!config.enabled}
              helperText={t('oidc.proxyBypassHelper')}
            />
          </Box>
        </AccordionDetails>
      </Accordion>
      )}

      {/* Claim Mapping */}
      <Card variant='outlined'>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-exchange-line' style={{ color: '#10b981' }} />
            {t('oidc.claimSection')}
          </Typography>

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr 1fr' }, gap: 2 }}>
            <TextField
              fullWidth
              label={t('oidc.claimEmail')}
              value={config.claim_email}
              onChange={e => setConfig({ ...config, claim_email: e.target.value })}
              placeholder='email'
              disabled={!config.enabled}
              helperText={t('oidc.claimEmailHelper')}
            />
            <TextField
              fullWidth
              label={t('oidc.claimName')}
              value={config.claim_name}
              onChange={e => setConfig({ ...config, claim_name: e.target.value })}
              placeholder='name'
              disabled={!config.enabled}
              helperText={t('oidc.claimNameHelper')}
            />
            <TextField
              fullWidth
              label={t('oidc.claimGroups')}
              value={config.claim_groups}
              onChange={e => setConfig({ ...config, claim_groups: e.target.value })}
              placeholder='groups'
              disabled={!config.enabled}
              helperText={t('oidc.claimGroupsHelper')}
            />
          </Box>
        </CardContent>
      </Card>

      {/* User Provisioning */}
      <Card variant='outlined'>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-user-add-line' style={{ color: '#8b5cf6' }} />
            {t('oidc.provisionSection')}
          </Typography>

          <FormControlLabel
            control={
              <Switch
                checked={config.auto_provision}
                onChange={e => setConfig({ ...config, auto_provision: e.target.checked })}
                disabled={!config.enabled}
              />
            }
            label={
              <Box>
                <Typography variant='body1' sx={{ fontWeight: 600 }}>
                  {t('oidc.autoProvision')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('oidc.autoProvisionDesc')}
                </Typography>
              </Box>
            }
            sx={{ mb: 2, display: 'flex' }}
          />

          {/* A tenant IdP never links an existing account by e-mail, so the
              linking switches have no meaning there: it filters by domain. */}
          {isTenant ? (
            <TextField
              fullWidth
              label={t('oidc.tenantConnections.allowedDomains')}
              value={allowedDomains}
              onChange={e => setAllowedDomains(e.target.value)}
              placeholder='acme.example, acme.fr'
              disabled={!config.enabled || domainsLocked}
              helperText={domainsLocked ? t('oidc.tenantConnections.allowedDomainsLocked') : t('oidc.tenantConnections.allowedDomainsHelper')}
              sx={{ mb: 3 }}
            />
          ) : (
            <>
          <FormControlLabel
            control={
              <Switch
                checked={config.require_verified_email}
                onChange={e => setConfig({ ...config, require_verified_email: e.target.checked })}
                disabled={!config.enabled}
              />
            }
            label={
              <Box>
                <Typography variant='body1' sx={{ fontWeight: 600 }}>
                  {t('oidc.requireVerifiedEmail')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('oidc.requireVerifiedEmailDesc')}
                </Typography>
              </Box>
            }
            sx={{ mb: 2, display: 'flex' }}
          />

              <FormControlLabel
            control={
              <Switch
                checked={config.idp_verifies_email}
                onChange={e => setConfig({ ...config, idp_verifies_email: e.target.checked })}
                disabled={!config.enabled}
              />
            }
            label={
              <Box>
                <Typography variant='body1' sx={{ fontWeight: 600 }}>
                  {t('oidc.idpVerifiesEmail')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('oidc.idpVerifiesEmailDesc')}
                </Typography>
              </Box>
            }
            sx={{ mb: 3, display: 'flex' }}
          />
            </>
          )}

          <FormControlLabel
            control={
              <Switch
                checked={!!config.require_group}
                onChange={e => setConfig({ ...config, require_group: e.target.checked })}
                disabled={!config.enabled}
              />
            }
            label={
              <Box>
                <Typography variant='body1' sx={{ fontWeight: 600 }}>
                  {t('oidc.requireGroup')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('oidc.requireGroupDesc')}
                </Typography>
              </Box>
            }
            sx={{ mb: 3, display: 'flex' }}
          />

          <FormControl fullWidth sx={{ mb: 3 }} disabled={!config.enabled || !!config.require_group}>
            <InputLabel>{t('oidc.defaultRole')}</InputLabel>
            <Select
              value={config.default_role}
              label={t('oidc.defaultRole')}
              onChange={e => setConfig({ ...config, default_role: e.target.value })}
            >
              {availableRoles.map(role => (
                <MenuItem key={role.id} value={role.id}>{role.is_system ? t(`rbac.roles.${role.id}`) : role.name}</MenuItem>
              ))}
            </Select>
            <Typography variant='caption' sx={{ mt: 0.5, opacity: 0.6 }}>
              {config.require_group ? t('oidc.defaultRoleUnused') : t('oidc.defaultRoleHelper')}
            </Typography>
          </FormControl>

          {/* Group-to-role mapping */}
          <Typography variant='subtitle2' sx={{ fontWeight: 600, mb: 1 }}>
            {t('oidc.groupMapping')}
          </Typography>
          <Typography variant='body2' sx={{ opacity: 0.6, mb: 2 }}>
            {showScopePickers ? t('oidc.groupMappingScopedDesc') : t('oidc.groupMappingDesc')} {t('mappingScope.patternHelp')}
          </Typography>

          <FormControl size='small' sx={{ mb: 2, maxWidth: 420 }} disabled={!config.enabled}>
            <InputLabel>{t('oidc.mappingStrategy')}</InputLabel>
            <Select
              value={config.group_mapping_strategy || 'first_match'}
              label={t('oidc.mappingStrategy')}
              onChange={e => setConfig({ ...config, group_mapping_strategy: e.target.value })}
            >
              <MenuItem value='first_match'>{t('oidc.mappingStrategyFirstMatch')}</MenuItem>
              <MenuItem value='cumulative'>{t('oidc.mappingStrategyCumulative')}</MenuItem>
            </Select>
            <Typography variant='caption' sx={{ mt: 0.5, opacity: 0.6, display: 'block' }}>
              {config.group_mapping_strategy === 'cumulative'
                ? t('oidc.mappingStrategyCumulativeHelper')
                : t('oidc.mappingStrategyFirstMatchHelper')}
            </Typography>
          </FormControl>

          {groupMappings.map((mapping, index) => {
            const rowTenant = mapping.tenant || (isTenant ? tenants[0]?.id : 'default')
            const tenantVdcs = vdcs.filter(v => v.tenantId === rowTenant)
            // A mapping written before a tenant or vDC was deleted keeps its id
            // as an option, so the Select stays controlled and the stale value
            // is visible instead of silently blanking on load.
            const allPublished = rowTenant === ALL_PUBLISHED_TENANTS
            const tenantMissing = rowTenant && !allPublished && !tenants.some(x => x.id === rowTenant)
            // Only the roles that stand in the row's tenant (ui#1336): the
            // server refuses the others. The current value stays listed so the
            // Select remains controlled.
            const rowRoles = availableRoles.filter(role => role.id === mapping.role || roleStandsInMappingTenant(role, rowTenant))
            const vdcMissing = mapping.vdc && !tenantVdcs.some(v => v.id === mapping.vdc)

            return (
              <Box key={index} sx={MAPPING_ROW_SX}>
                <MappingOrderButtons
                  index={index}
                  count={groupMappings.length}
                  disabled={!config.enabled}
                  onMove={moveGroupMapping}
                  upLabel={t('common.moveUp')}
                  downLabel={t('common.moveDown')}
                />
                <Box sx={MAPPING_FIELDS_SX}>
                  <TextField
                    size='small'
                    label={t('oidc.groupName')}
                    value={mapping.group}
                    onChange={e => updateGroupMapping(index, 'group', e.target.value)}
                    disabled={!config.enabled}
                    sx={{ flex: '1 1 180px', minWidth: 160 }}
                    placeholder='admins, devops, viewers...'
                  />
                  {showTenantPicker && (
                      <FormControl size='small' sx={{ width: SCOPE_FIELD_WIDTH }} disabled={!config.enabled}>
                        <InputLabel>{t('oidc.tenant')}</InputLabel>
                        <Select
                          value={rowTenant}
                          label={t('oidc.tenant')}
                          onChange={e => updateGroupMapping(index, 'tenant', e.target.value)}
                        >
                          {tenantMissing && <MenuItem value={rowTenant}>{rowTenant}</MenuItem>}
                          <MenuItem value={ALL_PUBLISHED_TENANTS}>{t('oidc.allPublishedTenants')}</MenuItem>
                          {tenants.map(tenant => (
                            <MenuItem key={tenant.id} value={tenant.id}>{tenant.name}</MenuItem>
                          ))}
                        </Select>
                      </FormControl>
                  )}
                  {showVdcPicker && (
                      <FormControl size='small' sx={{ width: SCOPE_FIELD_WIDTH }} disabled={!config.enabled || allPublished}>
                        <InputLabel shrink>{t('oidc.vdc')}</InputLabel>
                        <Select
                          value={mapping.vdc || ''}
                          label={t('oidc.vdc')}
                          displayEmpty
                          notched
                          onChange={e => updateGroupMapping(index, 'vdc', e.target.value)}
                        >
                          <MenuItem value=''>{t('oidc.vdcWholeTenant')}</MenuItem>
                          {vdcMissing && <MenuItem value={mapping.vdc}>{mapping.vdc}</MenuItem>}
                          {tenantVdcs.map(vdc => (
                            <MenuItem key={vdc.id} value={vdc.id}>{vdc.name}</MenuItem>
                          ))}
                        </Select>
                      </FormControl>
                  )}
                  <FormControl size='small' sx={{ width: SCOPE_FIELD_WIDTH }} disabled={!config.enabled}>
                    <InputLabel>{t('oidc.role')}</InputLabel>
                    <Select
                      value={mapping.role}
                      label={t('oidc.role')}
                      onChange={e => updateGroupMapping(index, 'role', e.target.value)}
                    >
                      {rowRoles.map(role => (
                        <MenuItem key={role.id} value={role.id}>{role.is_system ? t(`rbac.roles.${role.id}`) : role.name}</MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                  <MappingScopeFields
                    value={mapping}
                    onChange={scope => updateGroupScope(index, scope)}
                    types={rowTenant === 'default' ? MAPPING_SCOPE_TYPES : FREE_TEXT_SCOPES}
                    inventory={rowTenant === 'default' ? inventory : null}
                    disabled={!config.enabled || allPublished || !!mapping.vdc || !roleTakesScope(mapping.role)}
                    width={SCOPE_FIELD_WIDTH}
                  />
                </Box>
                <IconButton size='small' onClick={() => removeGroupMapping(index)} disabled={!config.enabled}>
                  <i className='ri-delete-bin-line' />
                </IconButton>
              </Box>
            )
          })}

          <Button
            size='small'
            variant='text'
            onClick={addGroupMapping}
            disabled={!config.enabled}
            startIcon={<i className='ri-add-line' />}
            sx={{ mt: 1 }}
          >
            {t('oidc.addMapping')}
          </Button>
        </CardContent>
      </Card>

      {/* Provider Presets (info card) */}
      <Card variant='outlined' sx={{ bgcolor: 'action.hover' }}>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-lightbulb-line' style={{ color: '#f59e0b' }} />
            {t('oidc.presetsSection')}
          </Typography>

          <Typography variant='body2' sx={{ mb: 1 }}>
            {t('oidc.presetsDesc')}
          </Typography>

          <Box component='ul' sx={{ pl: 2, '& li': { mb: 0.5 } }}>
            <li>
              <Typography variant='body2'>
                <strong>Keycloak:</strong> <code>https://keycloak.example.com/realms/{'<realm>'}</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>Azure AD / Entra:</strong> <code>{'https://login.microsoftonline.com/<tenant-id>/v2.0'}</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>Okta:</strong> <code>{'https://<org>.okta.com'}</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>Google Workspace:</strong> <code>https://accounts.google.com</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>Auth0:</strong> <code>{'https://<tenant>.auth0.com'}</code>
              </Typography>
            </li>
          </Box>
        </CardContent>
      </Card>

      {/* Actions */}
      <Card variant='outlined'>
        <CardContent>
          <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
            <Button
              variant='contained'
              onClick={handleSave}
              disabled={saving}
              startIcon={saving ? <CircularProgress size={16} /> : <i className='ri-save-line' />}
            >
              {saving ? t('oidc.saving') : t('oidc.save')}
            </Button>

            <Button
              variant='outlined'
              onClick={handleTest}
              disabled={testing || !config.enabled || !config.issuer_url}
              startIcon={testing ? <CircularProgress size={16} /> : <i className='ri-search-eye-line' />}
            >
              {testing ? t('oidc.testing') : t('oidc.testDiscovery')}
            </Button>

            <Button
              variant='outlined'
              color='secondary'
              onClick={loadConfig}
              disabled={saving || testing}
              startIcon={<i className='ri-refresh-line' />}
            >
              {t('oidc.reset')}
            </Button>

            {isTenant && onDeleted && configured && (
              <Button
                variant='outlined'
                color='error'
                onClick={() => setConfirmDelete(true)}
                disabled={saving || testing || deleting}
                startIcon={<i className='ri-delete-bin-line' />}
                sx={{ ml: 'auto' }}
              >
                {t('oidc.tenantConnections.delete')}
              </Button>
            )}
          </Box>
        </CardContent>
      </Card>

      <Dialog open={confirmDelete} onClose={() => !deleting && setConfirmDelete(false)} maxWidth='xs' fullWidth>
        <DialogTitle>{t('oidc.tenantConnections.deleteTitle')}</DialogTitle>
        <DialogContent>
          <Typography variant='body2'>{t('oidc.tenantConnections.deleteConfirm')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmDelete(false)} disabled={deleting}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' onClick={handleDelete} disabled={deleting}>
            {deleting ? <CircularProgress size={16} /> : t('oidc.tenantConnections.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
