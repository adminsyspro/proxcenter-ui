'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'

import { secretRetypeText } from '@/lib/crypto/secretRetypeText'

import MappingOrderButtons from './MappingOrderButtons'
import { LdapTestChecks, LdapUserLookupDiagnostic } from './LdapDiagnostics'
import type { LdapTestCheck } from './LdapDiagnostics'
import MappingScopeFields, { MAPPING_FIELDS_SX, MAPPING_ROW_SX, useScopeInventory } from './MappingScopeFields'
import { MAPPING_SCOPE_TYPES, pickRowExtras, type GroupRoleEntry } from '@/lib/auth/groupMapping'
import { moveMappingRow } from '@/lib/settings/mappingOrder'
import { changeMappingRole, renameMappingGroup, roleTakesScope, savedExtras } from '@/lib/settings/mappingRows'

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CircularProgress,
  Divider,
  FormControl,
  FormControlLabel,
  IconButton,
  InputAdornment,
  InputLabel,
  MenuItem,
  Select,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'

// The form state of /api/v1/auth/ldap; require_group and allowed_groups come
// from the saved configuration only.
interface LdapConfigForm {
  enabled: boolean
  url: string
  bind_dn: string
  bind_password: string
  base_dn: string
  user_filter: string
  email_attribute: string
  name_attribute: string
  tls_insecure: boolean
  ca_cert: string
  group_attribute: string
  group_mapping_strategy: string
  default_role: string
  require_group?: boolean
  allowed_groups?: string[]
}

// Every mapping row has the same field widths, so the columns line up.
const MAPPING_FIELD_WIDTH = 190

// An RBAC role of /api/v1/rbac/roles, offered as the role of a group.
interface RbacRole {
  id: string
  name: string
  is_system?: boolean
}

interface LdapTestResult {
  success: boolean
  message: string
  checks?: LdapTestCheck[]
}

/**
 * LdapConfigTab - Configuration LDAP/Active Directory
 * 
 * L'authentification LDAP est gérée par l'orchestrator Go pour des raisons de sécurité :
 * - Les credentials LDAP ne transitent jamais par le navigateur
 * - Le binding et la recherche sont effectués côté serveur
 * - Le mot de passe bind est chiffré en base de données
 */
export default function LdapConfigTab() {
  const t = useTranslations()
  
  const [config, setConfig] = useState<LdapConfigForm>({
    enabled: false,
    url: '',
    bind_dn: '',
    bind_password: '',
    base_dn: '',
    user_filter: '(uid={{username}})',
    email_attribute: 'mail',
    name_attribute: 'cn',
    tls_insecure: false,
    ca_cert: '',
    group_attribute: 'memberOf',
    group_mapping_strategy: 'first_match',
    default_role: 'role_viewer',
  })

  const [groupMappings, setGroupMappings] = useState<GroupRoleEntry[]>([])
  const [availableRoles, setAvailableRoles] = useState<RbacRole[]>([])

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [testResult, setTestResult] = useState<LdapTestResult | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [hasBindPassword, setHasBindPassword] = useState(false)

  const hasScopedRow = groupMappings.some(m => m.scope)
  const inventory = useScopeInventory(hasScopedRow)
  const cumulative = config.group_mapping_strategy === 'cumulative'
  // Same rule as isLdapMappingAuthoritative: no default role then.
  const defaultRoleUnused = groupMappings.length > 0 && (cumulative || hasScopedRow)
  const updateMapping = (index: number, change: (row: GroupRoleEntry) => GroupRoleEntry) =>
    setGroupMappings(rows => rows.map((row, i) => (i === index ? change(row) : row)))

  useEffect(() => {
    void loadConfig()
  }, [])

  const loadConfig = async () => {
    try {
      setLoading(true)
      setError('')
      const res = await fetch('/api/v1/auth/ldap')

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}))
        setError(errData.error || t('ldap.loadError'))
        return
      }

      const data = await res.json()

      if (data.data) {
        // The route answers the ordered entry list, but a flat { group: role }
        // object is still accepted so a stale cached payload cannot wipe the
        // mapping on the next save.
        let mappings: GroupRoleEntry[] = []
        try {
          const parsed: Partial<GroupRoleEntry>[] | Record<string, string> = typeof data.data.group_role_mapping === 'string'
            ? JSON.parse(data.data.group_role_mapping || '[]')
            : (data.data.group_role_mapping || [])
          mappings = Array.isArray(parsed)
            ? parsed.map(m => ({ group: m.group || '', role: m.role || '', ...pickRowExtras(m) }))
            : Object.entries(parsed).map(([group, role]) => ({ group, role }))
        } catch {}
        setGroupMappings(mappings)

        setConfig(prev => ({
          ...prev,
          ...data.data,
          bind_password: '' // Ne jamais pré-remplir le mot de passe
        }))
        setHasBindPassword(data.data.hasBindPassword || false)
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
      console.error('Error loading LDAP config:', e)
      setError(t('ldap.loadError'))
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
      // Build the ordered group_role_mapping list. Trim group names so a
      // copy-paste from AD with a stray leading space doesn't silently
      // break the mapping at login time. The order is meaningful: the login
      // path reads the rows from the top down (issue #992).
      const mappingEntries: GroupRoleEntry[] = []
      for (const m of groupMappings) {
        const key = (m.group || '').trim()
        if (key && m.role) mappingEntries.push({ group: key, role: m.role, ...savedExtras(m) })
      }

      const res = await fetch('/api/v1/auth/ldap', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...config,
          group_role_mapping: JSON.stringify(mappingEntries),
        }),
      })

      const data = await res.json()

      if (!res.ok) {
        setError(secretRetypeText(data, t) || data.error || t('ldap.saveError'))
        return
      }

      setSuccess(t('ldap.saveSuccess'))
      
      // Mettre à jour l'indicateur de mot de passe
      if (config.bind_password) {
        setHasBindPassword(true)
        setConfig(prev => ({ ...prev, bind_password: '' }))
      }
    } catch (e) {
      setError(t('ldap.connectionError'))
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
      const res = await fetch('/api/v1/auth/ldap/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      })

      const data = await res.json()

      // With `checks` (orchestrator >= roadmap#38) the list says what was and
      // was not verified; the summary line then stays short and localized.
      const checks = Array.isArray(data.checks) ? data.checks : []
      if (res.ok && data.success) {
        setTestResult({ success: true, message: checks.length ? t('ldap.checks.successSummary') : (data.message || t('ldap.testSuccess')), checks })
      } else {
        setTestResult({ success: false, message: secretRetypeText(data, t) || data.error || data.message || t('ldap.testFailed'), checks })
      }
    } catch (e) {
      setTestResult({ success: false, message: t('ldap.connectionError') })
    } finally {
      setTesting(false)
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
        <Typography variant='body2' sx={{ opacity: 0.7, mb: 1 }}>
          {t('ldap.description')}
        </Typography>
        <Alert severity='info' icon={<i className='ri-shield-check-line' />}>
          {t('ldap.securityInfo')}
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
          data-testid='ldap-test-result'
        >
          {testResult.message}
          <LdapTestChecks checks={testResult.checks} />
        </Alert>
      )}

      {/* Activation */}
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
                  {t('ldap.enableLdap')}
                </Typography>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>
                  {t('ldap.enableLdapDesc')}
                </Typography>
              </Box>
            }
          />
        </CardContent>
      </Card>

      {/* Configuration Serveur */}
      <Card variant='outlined'>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-server-line' style={{ color: '#3b82f6' }} />
            {t('ldap.serverSection')}
          </Typography>

          <TextField
            fullWidth
            label={t('ldap.serverUrl')}
            value={config.url}
            onChange={e => setConfig({ ...config, url: e.target.value })}
            placeholder={t('ldap.serverUrlPlaceholder')}
            disabled={!config.enabled}
            helperText={t('ldap.serverUrlHelper')}
            sx={{ mb: 2 }}
          />

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2, mb: 2 }}>
            <TextField
              fullWidth
              label={t('ldap.bindDn')}
              value={config.bind_dn}
              onChange={e => setConfig({ ...config, bind_dn: e.target.value })}
              placeholder={t('ldap.bindDnPlaceholder')}
              disabled={!config.enabled}
              helperText={t('ldap.bindDnHelper')}
            />

            <TextField
              fullWidth
              label={t('ldap.bindPassword')}
              type={showPassword ? 'text' : 'password'}
              value={config.bind_password}
              onChange={e => setConfig({ ...config, bind_password: e.target.value })}
              disabled={!config.enabled}
              placeholder={hasBindPassword ? '••••••••' : t('ldap.bindPasswordPlaceholder')}
              helperText={hasBindPassword ? t('ldap.bindPasswordKeep') : ''}
              slotProps={{ input: {
                endAdornment: (
                  <InputAdornment position='end'>
                    <IconButton size='small' onClick={() => setShowPassword(!showPassword)}>
                      <i className={showPassword ? 'ri-eye-off-line' : 'ri-eye-line'} />
                    </IconButton>
                  </InputAdornment>
                ),
              } }}
            />
          </Box>

          <TextField
            fullWidth
            label={t('ldap.baseDn')}
            value={config.base_dn}
            onChange={e => setConfig({ ...config, base_dn: e.target.value })}
            placeholder={t('ldap.baseDnPlaceholder')}
            disabled={!config.enabled}
            helperText={t('ldap.baseDnHelper')}
          />

          <Box sx={{ display: 'flex', flexDirection: 'column', mt: 2, gap: 0.5 }}>
            <FormControlLabel
              control={
                <Switch
                  checked={config.tls_insecure}
                  onChange={e => setConfig({ ...config, tls_insecure: e.target.checked })}
                  disabled={!config.enabled}
                />
              }
              label={t('ldap.tlsInsecure')}
            />
          </Box>

          {/* CA privée (#981) : sans elle, un LDAPS signé en interne n'était
              joignable qu'en désactivant la vérification du certificat. Le champ
              disparaît quand cette vérification est coupée, puisque la CA ne
              servirait alors à rien. La valeur saisie reste en mémoire et est
              réaffichée dès que l'interrupteur repasse à off. */}
          {!config.tls_insecure && (
            <TextField
              fullWidth
              multiline
              minRows={4}
              maxRows={12}
              label={t('ldap.caCert')}
              value={config.ca_cert || ''}
              onChange={e => setConfig({ ...config, ca_cert: e.target.value })}
              placeholder={t('ldap.caCertPlaceholder')}
              disabled={!config.enabled}
              helperText={t('ldap.caCertHelper')}
              sx={{ mt: 2, '& .MuiInputBase-input': { fontFamily: 'monospace', fontSize: '0.8125rem' } }}
            />
          )}
        </CardContent>
      </Card>

      {/* Configuration Recherche */}
      <Card variant='outlined'>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-search-line' style={{ color: '#10b981' }} />
            {t('ldap.userSearchSection')}
          </Typography>

          <TextField
            fullWidth
            label={t('ldap.userFilter')}
            value={config.user_filter}
            onChange={e => setConfig({ ...config, user_filter: e.target.value })}
            placeholder={t('ldap.userFilterPlaceholder')}
            disabled={!config.enabled}
            helperText={t('ldap.userFilterHelper')}
            sx={{ mb: 2 }}
          />

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
            <TextField
              fullWidth
              label={t('ldap.emailAttribute')}
              value={config.email_attribute}
              onChange={e => setConfig({ ...config, email_attribute: e.target.value })}
              placeholder='mail'
              disabled={!config.enabled}
              helperText={t('ldap.emailAttributeHelper')}
            />

            <TextField
              fullWidth
              label={t('ldap.nameAttribute')}
              value={config.name_attribute}
              onChange={e => setConfig({ ...config, name_attribute: e.target.value })}
              placeholder={`cn ${t('common.or')} displayName`}
              disabled={!config.enabled}
              helperText={t('ldap.nameAttributeHelper')}
            />
          </Box>
        </CardContent>
      </Card>

      {/* Group → Role Mapping */}
      <Card variant='outlined'>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-team-line' style={{ color: '#8b5cf6' }} />
            {t('ldap.groupMappingSection')}
          </Typography>
          <Typography variant='body2' sx={{ opacity: 0.6, mb: 2 }}>
            {t('ldap.groupMappingDesc')}
          </Typography>

          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2, mb: 3 }}>
            <TextField
              fullWidth
              label={t('ldap.groupAttribute')}
              value={config.group_attribute}
              onChange={e => setConfig({ ...config, group_attribute: e.target.value })}
              placeholder='memberOf'
              disabled={!config.enabled}
              helperText={t('ldap.groupAttributeHelper')}
            />

            <FormControl fullWidth disabled={!config.enabled}>
              <InputLabel>{t('ldap.defaultRole')}</InputLabel>
              <Select
                value={config.default_role}
                onChange={e => setConfig({ ...config, default_role: e.target.value })}
                label={t('ldap.defaultRole')}
              >
                {availableRoles.map(role => (
                  <MenuItem key={role.id} value={role.id}>{role.is_system ? t(`rbac.roles.${role.id}`) : role.name}</MenuItem>
                ))}
              </Select>
              <Typography variant='caption' sx={{ mt: 0.5, ml: 1.5, opacity: 0.6 }}>
                {defaultRoleUnused ? t('ldap.defaultRoleUnused') : t('ldap.defaultRoleHelper')}
              </Typography>
            </FormControl>
          </Box>

          <Divider sx={{ mb: 2 }} />

          <Typography variant='body2' sx={{ fontWeight: 600, mb: 1.5 }}>
            {t('ldap.groupMapping')}
          </Typography>
          <Typography variant='body2' sx={{ opacity: 0.6, mb: 2 }}>
            {t('mappingScope.patternHelp')}
          </Typography>

          <FormControl size='small' sx={{ mb: 2, width: '100%', maxWidth: 420 }} disabled={!config.enabled}>
            <InputLabel>{t('oidc.mappingStrategy')}</InputLabel>
            <Select
              value={config.group_mapping_strategy || 'first_match'}
              label={t('oidc.mappingStrategy')}
              onChange={e => setConfig({ ...config, group_mapping_strategy: e.target.value })}
            >
              <MenuItem value='first_match'>{t('oidc.mappingStrategyFirstMatch')}</MenuItem>
              <MenuItem value='cumulative'>{t('oidc.mappingStrategyCumulative')}</MenuItem>
            </Select>
            <Typography variant='caption' sx={{ mt: 0.5, display: 'block' }}>
              {cumulative ? t('oidc.mappingStrategyCumulativeHelper') : t('ldap.groupMappingOrderDesc')}
            </Typography>
          </FormControl>

          {groupMappings.map((mapping, index) => (
            <Box key={index} sx={MAPPING_ROW_SX}>
              <MappingOrderButtons
                index={index}
                count={groupMappings.length}
                disabled={!config.enabled}
                onMove={(i, delta) => setGroupMappings(rows => moveMappingRow(rows, i, delta))}
                upLabel={t('common.moveUp')}
                downLabel={t('common.moveDown')}
              />
              <Box sx={MAPPING_FIELDS_SX}>
                <TextField
                  size='small'
                  label={t('ldap.groupName')}
                  value={mapping.group}
                  onChange={e => updateMapping(index, row => renameMappingGroup(row, e.target.value))}
                  disabled={!config.enabled}
                  placeholder='CN=Admins,OU=Groups,DC=...'
                  sx={{ flex: '1 1 240px', minWidth: 200 }}
                />
                <FormControl size='small' sx={{ width: MAPPING_FIELD_WIDTH }} disabled={!config.enabled}>
                  <InputLabel>{t('ldap.role')}</InputLabel>
                  <Select
                    value={mapping.role}
                    onChange={e => updateMapping(index, row => changeMappingRole(row, e.target.value))}
                    label={t('ldap.role')}
                  >
                    {availableRoles.map(role => (
                      <MenuItem key={role.id} value={role.id}>{role.is_system ? t(`rbac.roles.${role.id}`) : role.name}</MenuItem>
                    ))}
                  </Select>
                </FormControl>
                <MappingScopeFields
                  value={mapping}
                  onChange={scope => updateMapping(index, row => ({ ...row, ...scope }))}
                  types={MAPPING_SCOPE_TYPES}
                  inventory={inventory}
                  disabled={!config.enabled || !roleTakesScope(mapping.role)}
                  width={MAPPING_FIELD_WIDTH}
                />
              </Box>
              <IconButton
                size='small'
                color='error'
                disabled={!config.enabled}
                onClick={() => setGroupMappings(groupMappings.filter((_, i) => i !== index))}
              >
                <i className='ri-delete-bin-line' />
              </IconButton>
            </Box>
          ))}

          <Button
            size='small'
            variant='outlined'
            startIcon={<i className='ri-add-line' />}
            disabled={!config.enabled}
            onClick={() => setGroupMappings([...groupMappings, { group: '', role: 'role_viewer' }])}
            sx={{ mt: 1 }}
          >
            {t('ldap.addMapping')}
          </Button>

          <Divider sx={{ my: 2 }} />

          <Typography variant='body2' sx={{ fontWeight: 600, mb: 1 }}>
            {t('ldap.accessRestriction')}
          </Typography>
          <Typography variant='body2' sx={{ opacity: 0.6, mb: 2 }}>
            {t('ldap.accessRestrictionDesc')}
          </Typography>

          <FormControlLabel
            control={
              <Switch
                checked={config.require_group || false}
                onChange={e => setConfig({ ...config, require_group: e.target.checked })}
                disabled={!config.enabled}
              />
            }
            label={t('ldap.requireGroup')}
            sx={{ mb: 2 }}
          />

          {config.require_group && (
            <>
              {(config.allowed_groups || []).map((group, index) => (
                <Box key={index} sx={{ display: 'flex', gap: 1.5, mb: 1.5, alignItems: 'center' }}>
                  <TextField
                    size='small'
                    fullWidth
                    label={t('ldap.allowedGroup')}
                    value={group}
                    onChange={e => {
                      const updated = [...(config.allowed_groups || [])]
                      updated[index] = e.target.value
                      setConfig({ ...config, allowed_groups: updated })
                    }}
                    disabled={!config.enabled}
                    placeholder='CN=ProxCenter-Users,OU=Groups,DC=...'
                  />
                  <IconButton
                    size='small'
                    color='error'
                    disabled={!config.enabled}
                    onClick={() => {
                      const updated = (config.allowed_groups || []).filter((_, i) => i !== index)
                      setConfig({ ...config, allowed_groups: updated })
                    }}
                  >
                    <i className='ri-delete-bin-line' />
                  </IconButton>
                </Box>
              ))}
              <Button
                size='small'
                variant='outlined'
                startIcon={<i className='ri-add-line' />}
                disabled={!config.enabled}
                onClick={() => setConfig({ ...config, allowed_groups: [...(config.allowed_groups || []), ''] })}
                sx={{ mt: 1 }}
              >
                {t('ldap.addAllowedGroup')}
              </Button>
            </>
          )}
        </CardContent>
      </Card>

      {/* Diagnostic de recherche d'utilisateur (roadmap#38), en lecture seule */}
      <LdapUserLookupDiagnostic
        config={config}
        groupMappings={groupMappings}
        inventory={inventory}
        disabled={!config.enabled}
        roleLabel={roleId => {
          const role = availableRoles.find(r => r.id === roleId)
          if (!role) return roleId
          return role.is_system ? t(`rbac.roles.${role.id}`) : role.name
        }}
      />

      {/* Aide Active Directory */}
      <Card variant='outlined' sx={{ bgcolor: 'action.hover' }}>
        <CardContent>
          <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-windows-line' style={{ color: '#0078d4' }} />
            {t('ldap.adConfigSection')}
          </Typography>

          <Typography variant='body2' sx={{ mb: 1 }}>
            {t('ldap.adConfigDesc')}
          </Typography>

          <Box component='ul' sx={{ pl: 2, '& li': { mb: 0.5 } }}>
            <li>
              <Typography variant='body2'>
                <strong>{t('ldap.serverUrl')}:</strong> <code>ldaps://dc.example.com:636</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>{t('ldap.bindDn')}:</strong> <code>CN=Service ProxCenter,OU=Services,DC=example,DC=com</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>{t('ldap.baseDn')}:</strong> <code>OU=Users,DC=example,DC=com</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>{t('ldap.userFilter')}:</strong> <code>(sAMAccountName={'{{username}}'})</code> {t('common.or')} <code>(userPrincipalName={'{{username}}'}@example.com)</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>{t('ldap.emailAttribute')}:</strong> <code>mail</code> {t('common.or')} <code>userPrincipalName</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>{t('ldap.nameAttribute')}:</strong> <code>displayName</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                <strong>{t('ldap.groupAttribute')}:</strong> <code>memberOf</code>
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                {t('ldap.adUsernameHelp')}
              </Typography>
            </li>
            <li>
              <Typography variant='body2'>
                {t('ldap.adNestedHelp')} <code>(memberOf:1.2.840.113556.1.4.1941:=CN=ProxCenter-Users,OU=Groups,DC=example,DC=com)</code>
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
              {saving ? t('ldap.saving') : t('ldap.save')}
            </Button>

            <Button
              variant='outlined'
              onClick={handleTest}
              disabled={testing || !config.enabled || !config.url}
              startIcon={testing ? <CircularProgress size={16} /> : <i className='ri-link' />}
            >
              {testing ? t('ldap.testing') : t('ldap.testConnection')}
            </Button>

            <Button
              variant='outlined'
              color='secondary'
              onClick={loadConfig}
              disabled={saving || testing}
              startIcon={<i className='ri-refresh-line' />}
            >
              {t('ldap.reset')}
            </Button>
          </Box>
        </CardContent>
      </Card>
    </Box>
  )
}
