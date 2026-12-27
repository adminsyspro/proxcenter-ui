'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useSession } from 'next-auth/react'

import { useLocale, useTranslations } from 'next-intl'
import {
  Alert, alpha, Autocomplete, Box, Button, Card, CardContent, Checkbox, Chip,
  Collapse, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  FormControl, IconButton, InputLabel, List, ListItem, ListItemIcon, ListItemText, MenuItem, Paper, Select, Tab, Table,
  TableBody, TableCell, TableContainer, TableHead, TablePagination, TableRow, Tabs,
  TextField, Tooltip, Typography
} from '@mui/material'

import { credentialsResetNotice } from '@/lib/auth/credentialsNotice'
import { getDateLocale } from '@/lib/i18n/date'
import { pageOf } from '@/lib/paging'
import { PAGE_SIZES, STICKY_PAGER_SX } from '@/components/ui/PagedRows'
import { usePageTitle } from "@/contexts/PageTitleContext"
import EnterpriseGuard from '@/components/guards/EnterpriseGuard'
import { Features, useLicense } from '@/contexts/LicenseContext'
import { useRBAC } from '@/contexts/RBACContext'
import { CardsSkeleton, TableSkeleton } from '@/components/skeletons'
import { WIDGET_REGISTRY, WIDGET_CATEGORIES } from '@/components/dashboard/widgetRegistry'
import RoleDefaultScopeEditor from './RoleDefaultScopeEditor'
import { formatScopeTarget, buildScopeOptions, buildVdcScopeOptions, buildVdcNameByPool } from './scope-options'
import { toggleWidget as toggleHiddenWidget, toggleWidgetCategory, widgetCategoryState } from './widget-visibility'
import { ceilingViolations, PUBLISHED_AUDIENCES, type RoleAudience } from '@/lib/rbac/rolePublication'
import {
  AUDIENCE_ICONS,
  AUDIENCE_LABEL_KEYS,
  ceilingFromRoles,
  isAssignableFromDialog,
  isServiceDeskRole,
  publishedTenantOptions,
  type RoleWire,
  type TenantOption,
} from '@/components/rbac/catalogueClient'
import RolePublicationEditor from '@/components/rbac/RolePublicationEditor'
import RevokeAssignmentsDialog, { type RevokedTenant } from '@/components/rbac/RevokeAssignmentsDialog'
import ServiceDeskTargetEditor from '@/components/rbac/ServiceDeskTargetEditor'
import ServiceDeskEditDialog, { type ServiceDeskAssignmentWire } from '@/components/rbac/ServiceDeskEditDialog'


// Types
interface Permission { id: string; name: string; category: string; description: string; is_dangerous: boolean }
interface PermissionCategory { id: string; label: string; permissions: Permission[] }
interface Role { id: string; name: string; description: string | null; is_system: boolean; color: string; permissions: Permission[]; user_count: number; default_scopes?: { scopeType: string; scopeTarget: string }[] | null }
interface User { id: string; email: string; name: string | null }
interface Assignment { id: string; user: User; role: { id: string; name: string; color: string }; scope_type: string; scope_target: string | null; granted_at: string; granted_by_email: string | null }
/** A role as GET /api/v1/rbac/roles returns it, catalogue fields included. */
type CatalogueRole = Role & Omit<RoleWire, 'color' | 'permissions'>
/** The assignments of one user, role, tenant and scope type: one row of the table. */
interface AssignmentGroup { user: User; role: { id: string }; tenant_id?: string; tenant_name?: string | null; scope_type: string; scope_targets: string[]; assignments: Assignment[] }
type VdcOption = Parameters<typeof buildVdcScopeOptions>[0][number]
type Translate = ((key: string, values?: Record<string, unknown>) => string) & Pick<ReturnType<typeof useTranslations>, 'rich'>

// Constants
const KUBERNETES_LOGO = '/images/kubernetes-logo.svg'
const scopeIcons: Record<string, string> = { global: 'ri-global-line', connection: 'ri-server-line', node: 'ri-computer-line', vm: 'ri-instance-line', tag: 'ri-price-tag-3-line', pool: 'ri-folder-shared-line', storage: 'ri-hard-drive-3-line', k8s_cluster: KUBERNETES_LOGO, k8s_project: KUBERNETES_LOGO, inherit: 'ri-links-line' }
const catIcons: Record<string, string> = { vm: 'ri-instance-line', storage: 'ri-hard-drive-3-line', node: 'ri-computer-line', connection: 'ri-server-line', backup: 'ri-archive-line', admin: 'ri-shield-user-line' }

// Roles that must NEVER be assigned in a non-default tenant. Two reasons
// stack here:
//  - Protected wildcard roles (super_admin / provider_admin) only make sense
//    on the provider tenant: super_admin is cross-tenant by design so binding
//    it under tenant-1 is misleading, and provider_admin's wildcard would let
//    a tenant operator escalate inside their own tenant.
//  - Legacy "global" roles (operator / vm_admin / viewer / vm_user) grant
//    automation.view which unlocks DRS / Site Recovery / Network Security /
//    Resources — pages Tenant Admin explicitly excludes.
//
// Kept in sync with PROTECTED_ROLE_IDS + PROVIDER_ONLY_ROLE_IDS in
// src/lib/rbac/index.ts (backend mirror).
const TENANT_FORBIDDEN_ROLE_IDS = new Set([
  'role_super_admin',
  'role_provider_admin',
  'role_operator',
  'role_vm_admin',
  'role_viewer',
  'role_vm_user',
])

const isAssignableToTenant = (role: any, tenantId: string) =>
  tenantId === 'default' || !TENANT_FORBIDDEN_ROLE_IDS.has(role?.id)

// Scope labels function
const getScopeLabels = (t: any): Record<string, string> => ({
  global: t('rbac.scopes.global'),
  connection: t('rbac.scopes.connection'),
  node: t('rbac.scopes.node'),
  vm: t('rbac.scopes.vmct'),
  tag: t('rbac.scopes.tag'),
  pool: t('rbac.scopes.pool'),
  storage: t('rbac.scopes.storage'),
  k8s_cluster: t('rbac.scopes.k8sCluster'),
  k8s_project: t('rbac.scopes.k8sProject'),
  inherit: t('rbac.scopes.inherit')
})

const timeAgo = (d: string | null | undefined, t?: any, locale?: string) => {
  if (!d) return t ? t('common.notAvailable') : 'N/A'
  const diff = Math.floor((Date.now() - new Date(d).getTime()) / 1000)

  if (diff < 60) return t ? t('time.justNow') : 'just now'
  if (diff < 3600) return t ? t('time.minutesAgo', { count: Math.floor(diff / 60) }) : `${Math.floor(diff / 60)} min ago`
  if (diff < 86400) return t ? t('time.hoursAgo', { count: Math.floor(diff / 3600) }) : `${Math.floor(diff / 3600)} h ago`

return new Date(d).toLocaleDateString(locale)
}

/** Leading icon of a permission row: reserved to the provider (ui#1336), dangerous, or plain. */
/** A scope or resource glyph: a Remix icon class, or an image path (the Kubernetes logo, as in the inventory tree). */
function ScopeGlyph({ icon, size, opacity, className }: { icon?: string; size: number; opacity?: number; className?: string }) {
  if (icon?.startsWith('/')) return <img src={icon} alt='' width={size} height={size} className={className} style={{ flexShrink: 0 }} />
  return <i className={[icon, className].filter(Boolean).join(' ')} style={{ fontSize: size, opacity }} />
}

function permissionIcon(perm: { is_dangerous?: boolean }, reserved: boolean, t: (key: string) => string) {
  if (reserved) {
    return <Tooltip title={t('rbacPage.catalogue.ceilingHint')} arrow><i className='ri-building-2-line' style={{ fontSize: '1.1rem' }} /></Tooltip>
  }
  if (perm.is_dangerous) {
    return <Tooltip title={t('rbac.dangerousPermission')} arrow><i className='ri-shield-flash-line' style={{ color: '#f59e0b', fontSize: '1.1rem' }} /></Tooltip>
  }

  return <i className='ri-checkbox-blank-circle-line' style={{ opacity: 0.2 }} />
}

// Role Dialog
function RoleDialog({ open, onClose, role, categories, onSave, t, roles = [] as any[], tenants = [] as TenantOption[], enableTenantMgmt = false }: any) {
  const [name, setName] = useState('')
  // Provider role catalogue (ui#1336): audience and publication.
  const [audience, setAudience] = useState<RoleAudience | null>(null)
  const [publishAll, setPublishAll] = useState(false)
  const [publishedTenants, setPublishedTenants] = useState<string[]>([])
  const [revoked, setRevoked] = useState<RevokedTenant[] | null>(null)
  const [description, setDescription] = useState('')
  const [color, setColor] = useState('#6366f1')
  const [selectedPerms, setSelectedPerms] = useState(new Set())
  const [hiddenWidgets, setHiddenWidgets] = useState<Set<string>>(new Set())
  const [defaultScopes, setDefaultScopes] = useState<{ scopeType: string; scopeTarget: string }[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(new Set())
  const [widgetExpanded, setWidgetExpanded] = useState(new Set())
  const isEdit = !!role

  useEffect(() => {
    if (role) {
      setName(role.name)
      setDescription(role.description || '')
      setColor(role.color || '#6366f1')
      setSelectedPerms(new Set(role.permissions.map((p: Permission) => p.id)))
      setHiddenWidgets(new Set(role.widget_overrides?.hidden || []))
      setDefaultScopes(Array.isArray(role.default_scopes) ? role.default_scopes : [])
      setAudience(role.audience ?? null)
      setPublishAll(!!role.publish_all)
      setPublishedTenants(role.published_tenants ?? [])
    } else {
      setName(''); setDescription(''); setColor('#6366f1'); setSelectedPerms(new Set()); setHiddenWidgets(new Set()); setDefaultScopes([])
      setAudience(enableTenantMgmt ? 'provider' : null)
      setPublishAll(false)
      setPublishedTenants([])
    }
    setRevoked(null)

    setExpanded(new Set(categories.map((c: PermissionCategory) => c.id)))
    setWidgetExpanded(new Set())
    setError('')
  }, [role, open, categories, enableTenantMgmt])

  // The catalogue applies to the custom roles of the provider tenant, edited
  // from the provider view.
  const showPublication = enableTenantMgmt && !role?.is_system && (!role || role.tenant_id === 'default')
  const isPublished = audience !== null && PUBLISHED_AUDIENCES.includes(audience)
  const ceiling = useMemo(() => ceilingFromRoles(roles), [roles])
  const overCeiling = useCallback(
    (permId: string) => isPublished && !!ceiling && ceilingViolations([permId], ceiling).length > 0,
    [isPublished, ceiling],
  )

  // A role published to tenants cannot carry provider-only permissions: they
  // are dropped as soon as the audience says so (the server refuses them too).
  const changeAudience = (next: RoleAudience) => {
    setAudience(next)
    if (PUBLISHED_AUDIENCES.includes(next) && ceiling) {
      setSelectedPerms((prev: Set<any>) => new Set([...prev].filter((id: any) => ceilingViolations([id], ceiling).length === 0)))
    }
  }

  const toggleWidget = (widgetType: string) => setHiddenWidgets(p => toggleHiddenWidget(p, widgetType))

  const toggleWidgetCat = (catId: string) => {
    const cats = WIDGET_REGISTRY ? Object.values(WIDGET_REGISTRY).filter(w => w.category === catId && !w.isSection) : []

    if (cats.length === 0) return
    const types = cats.map(w => w.type)

    setHiddenWidgets(p => toggleWidgetCategory(p, types))
  }

  const togglePerm = (id: string) => setSelectedPerms(p => { const n = new Set(p);

 n.has(id) ? n.delete(id) : n.add(id); 

return n })

  const toggleCat = (catId: string) => {
    const cat: PermissionCategory | undefined = categories.find((c: PermissionCategory) => c.id === catId)

    if (!cat) return
    const ids = cat.permissions.map(p => p.id).filter(id => !overCeiling(id))
    const all = ids.every(id => selectedPerms.has(id))

    setSelectedPerms(p => { const n = new Set(p);

 ids.forEach(id => all ? n.delete(id) : n.add(id)); 

return n })
  }

  const handleSave = async (confirmRevoke = false) => {
    if (!role?.is_system && !name.trim()) { setError(t('common.error'));

return }
    if (showPublication && isPublished && !publishAll && publishedTenants.length === 0) {
      setError(t('rbacPage.catalogue.noTenantSelected'))

      return
    }

    setLoading(true); setError('')

    // System roles only accept widget_overrides edits — the backend rejects
    // any other field change. For custom roles we send the full payload.
    const widgetOverrides = hiddenWidgets.size > 0 ? { hidden: Array.from(hiddenWidgets) } : null
    // A legacy role keeps its grandfathered publication until an audience is chosen.
    const publication = showPublication && audience !== null
      ? { audience, publish_all: isPublished && publishAll, published_tenants: isPublished && !publishAll ? publishedTenants : [] }
      : {}
    const payload = role?.is_system
      ? { widget_overrides: widgetOverrides }
      : {
          name: name.trim(), description: description.trim() || null, color, permissions: Array.from(selectedPerms), widget_overrides: widgetOverrides, default_scopes: defaultScopes,
          ...publication,
          ...(confirmRevoke ? { confirm_revoke: true } : {}),
        }

    try {
      const res = await fetch(isEdit ? `/api/v1/rbac/roles/${role.id}` : '/api/v1/rbac/roles', {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })

      const data = await res.json()

      if (res.status === 409 && data.code === 'REVOKE_CONFIRMATION_REQUIRED') {
        setRevoked(data.revoked || [])

        return
      }
      if (!res.ok) { setError(data.error || t('common.error'));

return }

      setRevoked(null)
      onSave(); onClose()
    } catch { setError(t('errors.connectionError')) } finally { setLoading(false) }
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='md' fullWidth>
      <DialogTitle><i className={isEdit ? 'ri-edit-line' : 'ri-add-line'} style={{marginRight:8}}/>{isEdit ? t('common.edit') : t('common.add')}</DialogTitle>
      {/* DialogTitle zeroes the content's top padding: the first fields' floating labels were clipped. */}
      <DialogContent sx={{ pt: '20px !important' }}>
        {error && <Alert severity='error' sx={{ mb: 2 }}>{error}</Alert>}
        <Box sx={{ display: 'flex', gap: 2, mb: 2 }}>
          <TextField fullWidth label={t('common.name')} value={name} onChange={e => setName(e.target.value)} disabled={role?.is_system} required />
          <TextField label={t('common.color')} type='color' value={color} onChange={e => setColor(e.target.value)} sx={{ width: 100 }} disabled={role?.is_system} />
        </Box>
        <TextField fullWidth label={t('common.description')} value={description} onChange={e => setDescription(e.target.value)} multiline rows={2} sx={{ mb: 2 }} disabled={role?.is_system} />
        {showPublication && (
          <Box sx={{ mb: 2 }}>
            <RolePublicationEditor
              audience={audience}
              onAudienceChange={changeAudience}
              publishAll={publishAll}
              onPublishAllChange={setPublishAll}
              tenantIds={publishedTenants}
              onTenantIdsChange={setPublishedTenants}
              tenants={tenants}
              legacy={!!role && !role.audience}
              disabled={loading}
              t={t}
            />
          </Box>
        )}
        <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, mb: 1, minWidth: 0 }}>
          <Typography variant='subtitle2' sx={{ fontWeight: 600, flexShrink: 0 }}>{t('rbacPage.permissionsCount', { count: selectedPerms.size })}</Typography>
          {isPublished && (
            <Typography variant='caption' noWrap title={t('rbacPage.catalogue.ceilingNotice')} sx={{ opacity: 0.7, minWidth: 0 }}>
              · {t('rbacPage.catalogue.ceilingNotice')}
            </Typography>
          )}
        </Box>
        {role?.is_system && <Alert severity='info' sx={{ mb: 1 }}>{t('rbac.cannotModifySystem')}</Alert>}
        <Paper variant='outlined' sx={{ maxHeight: 350, overflow: 'auto' }}>
          {categories.map((cat: PermissionCategory) => {
            const ids = cat.permissions.map(p => p.id)
            const sel = ids.filter(id => selectedPerms.has(id)).length
            const isExp = expanded.has(cat.id)

            
return (
              <Box key={cat.id}>
                <Box sx={{ display: 'flex', alignItems: 'center', px: 2, py: 1, bgcolor: 'action.hover', cursor: 'pointer' }} onClick={() => setExpanded(p => { const n = new Set(p);

 n.has(cat.id) ? n.delete(cat.id) : n.add(cat.id); 

return n })}>
                  <IconButton size='small'><i className={isExp ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} /></IconButton>
                  <i className={catIcons[cat.id] || 'ri-folder-line'} style={{ margin: '0 8px' }} />
                  <Typography variant='subtitle2' sx={{ flex: 1 }}>{t(`rbac.categories.${cat.id}`, { defaultValue: cat.label })}</Typography>
                  <Chip size='small' label={`${sel}/${cat.permissions.length}`} color={sel === cat.permissions.length ? 'primary' : 'default'} variant='outlined' sx={{ mr: 1 }} />
                  <Checkbox checked={sel === cat.permissions.length} indeterminate={sel > 0 && sel < cat.permissions.length} onChange={() => toggleCat(cat.id)} onClick={e => e.stopPropagation()} size='small' disabled={role?.is_system} />
                </Box>
                <Collapse in={isExp}>
                  <List dense disablePadding>
                    {cat.permissions.map((perm: any) => {
                      const reserved = overCeiling(perm.id)

                      return (
                        <ListItem key={perm.id} sx={{ pl: 6, borderBottom: '1px solid', borderColor: 'divider', opacity: reserved ? 0.5 : 1 }} secondaryAction={<Checkbox checked={selectedPerms.has(perm.id)} onChange={() => togglePerm(perm.id)} size='small' disabled={role?.is_system || reserved} />}>
                          <ListItemIcon sx={{ minWidth: 32 }}>{permissionIcon(perm, reserved, t)}</ListItemIcon>
                          <ListItemText primary={<code style={{ fontSize: '0.85rem' }}>{perm.name}</code>} secondary={t(`rbac.permDesc.${perm.id}`, { defaultValue: perm.description })} />
                        </ListItem>
                      )
                    })}
                  </List>
                </Collapse>
              </Box>
            )
          })}
        </Paper>

        {/* Role default scope (issue #383). Custom roles only — system roles
            bypass scope resolution via their super-admin/protected shortcuts. */}
        {!role?.is_system && (
          <Box sx={{ mt: 3 }}>
            <Typography variant='subtitle2' sx={{ mb: 0.5, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className='ri-links-line' style={{ fontSize: '1.1rem' }} />
              {t('rbacPage.defaultScope.title')}
              {defaultScopes.length > 0 && (
                <Chip size='small' label={defaultScopes.length} color='primary' variant='outlined' />
              )}
            </Typography>
            <RoleDefaultScopeEditor value={defaultScopes} onChange={setDefaultScopes} t={t} />
          </Box>
        )}

        {/* Widget visibility. Stored as a denylist, shown as an allowlist: a ticked
            box is a visible widget, like the permission boxes above. Always
            editable, including on system roles. */}
        <Box sx={{ mt: 3 }}>
          <Typography variant='subtitle2' sx={{ mb: 0.5, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-layout-grid-line' style={{ fontSize: '1.1rem' }} />
            {t('rbacPage.widgetVisibility.title')}
            {hiddenWidgets.size > 0 && (
              <Chip size='small' label={t('rbacPage.widgetVisibility.hiddenCount', { count: hiddenWidgets.size })} color='warning' variant='outlined' />
            )}
          </Typography>
          <Typography variant='caption' sx={{ display: 'block', mb: 1, opacity: 0.7 }}>
            {t('rbacPage.widgetVisibility.desc')}
          </Typography>
          <Paper variant='outlined' sx={{ maxHeight: 280, overflow: 'auto' }}>
            {WIDGET_CATEGORIES.map(wcat => {
              const widgets = Object.values(WIDGET_REGISTRY).filter(w => w.category === wcat.id && !w.isSection)

              if (widgets.length === 0) return null
              const catState = widgetCategoryState(hiddenWidgets, widgets.map(w => w.type))
              const isExp = widgetExpanded.has(wcat.id)

              return (
                <Box key={wcat.id}>
                  <Box sx={{ display: 'flex', alignItems: 'center', px: 2, py: 1, bgcolor: 'action.hover', cursor: 'pointer' }} onClick={() => setWidgetExpanded(p => { const n = new Set(p);

 n.has(wcat.id) ? n.delete(wcat.id) : n.add(wcat.id);

return n })}>
                    <IconButton size='small'><i className={isExp ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} /></IconButton>
                    <i className={wcat.icon} style={{ margin: '0 8px' }} />
                    <Typography variant='subtitle2' sx={{ flex: 1 }}>{t(`dashboard.categories.${wcat.id}`, { defaultValue: wcat.name })}</Typography>
                    <Chip size='small' label={`${catState.visible}/${catState.total}`} color={catState.checked ? 'primary' : 'warning'} variant='outlined' sx={{ mr: 1 }} />
                    <Checkbox checked={catState.checked} indeterminate={catState.indeterminate} onChange={() => toggleWidgetCat(wcat.id)} onClick={e => e.stopPropagation()} size='small' />
                  </Box>
                  <Collapse in={isExp}>
                    <List dense disablePadding>
                      {widgets.map(w => {
                        const widgetNameKey = w.type.replace(/-([a-z])/g, (m, c) => c.toUpperCase())
                        const widgetName = t(`dashboard.widgetNames.${widgetNameKey}`, { defaultValue: w.name })
                        const widgetDesc = t(`dashboard.widgetDescs.${widgetNameKey}`, { defaultValue: w.description })

                        return (
                          <ListItem key={w.type} sx={{ pl: 6, borderBottom: '1px solid', borderColor: 'divider' }} secondaryAction={<Checkbox checked={!hiddenWidgets.has(w.type)} onChange={() => toggleWidget(w.type)} size='small' />}>
                            <ListItemIcon sx={{ minWidth: 32 }}><i className={w.icon} style={{ fontSize: '1.1rem', opacity: 0.7 }} /></ListItemIcon>
                            <ListItemText primary={widgetName} secondary={widgetDesc} />
                          </ListItem>
                        )
                      })}
                    </List>
                  </Collapse>
                </Box>
              )
            })}
          </Paper>
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' onClick={() => void handleSave()} disabled={loading}>{loading ? t('common.saving') : isEdit ? t('common.update') : t('common.create')}</Button>
      </DialogActions>
      <RevokeAssignmentsDialog
        open={revoked !== null}
        roleName={name}
        revoked={revoked ?? []}
        loading={loading}
        onCancel={() => setRevoked(null)}
        onConfirm={() => void handleSave(true)}
        t={t}
      />
    </Dialog>
  )
}

/** Kubernetes project id -> "cluster / project", to name the targets of "k8s_project" assignments; empty without Kubernetes. */
function useK8sProjectNames(): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(() => new Map())

  useEffect(() => {
    let active = true
    fetch('/api/v1/k8s/projects')
      .then(res => (res.ok ? res.json() : { projects: [] }))
      .then(json => {
        if (active && Array.isArray(json?.projects)) setNames(new Map(json.projects.map((p: any) => [p.id, `${p.clusterName} / ${p.name}`])))
      })
      .catch(() => {})

    return () => { active = false }
  }, [])

  return names
}

/** Kubernetes cluster id -> name, to name the targets of "k8s_cluster" assignments; empty without Kubernetes. */
function useK8sClusterNames(): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(() => new Map())

  useEffect(() => {
    let active = true
    fetch('/api/v1/k8s/clusters')
      .then(res => (res.ok ? res.json() : { clusters: [] }))
      .then(json => {
        if (active && Array.isArray(json?.clusters)) setNames(new Map(json.clusters.map((c: any) => [c.id, c.name])))
      })
      .catch(() => {})

    return () => { active = false }
  }, [])

  return names
}

// Storage targets for the "storage" scope (issue #921). The inventory payload
// carries clusters, nodes and guests only, so the dialogs attach the rows of
// /api/v1/storage to it as `storages` for buildScopeOptions. Loaded once per
// dialog opening, in parallel with the inventory, and never blocks it.
function useInventoryWithStorages(open: boolean, inventory: any) {
  const [storages, setStorages] = useState<any[] | null>(null)
  // The tenant's Kubernetes clusters, for the "k8s_cluster" scope: none when
  // Kubernetes is not licensed or the caller cannot list them.
  const [k8sClusters, setK8sClusters] = useState<any[] | null>(null)
  // Their projects, for the "k8s_project" scope.
  const [k8sProjects, setK8sProjects] = useState<any[] | null>(null)

  useEffect(() => {
    if (!open || k8sProjects) return
    let active = true
    fetch('/api/v1/k8s/projects')
      .then(res => (res.ok ? res.json() : { projects: [] }))
      .then(json => { if (active) setK8sProjects(Array.isArray(json?.projects) ? json.projects : []) })
      .catch(() => { if (active) setK8sProjects([]) })

    return () => { active = false }
  }, [open, k8sProjects])

  useEffect(() => {
    if (!open || k8sClusters) return
    let active = true
    fetch('/api/v1/k8s/clusters')
      .then(res => (res.ok ? res.json() : { clusters: [] }))
      .then(json => { if (active) setK8sClusters(Array.isArray(json?.clusters) ? json.clusters : []) })
      .catch(() => { if (active) setK8sClusters([]) })

    return () => { active = false }
  }, [open, k8sClusters])

  useEffect(() => {
    if (!open || storages) return
    let active = true
    fetch('/api/v1/storage')
      .then(res => (res.ok ? res.json() : { data: [] }))
      .then(json => { if (active) setStorages(Array.isArray(json?.data) ? json.data : []) })
      .catch(() => { if (active) setStorages([]) })

    return () => { active = false }
  }, [open, storages])

  return useMemo(
    () => (inventory ? { ...inventory, storages: storages ?? [], k8sClusters: k8sClusters ?? [], k8sProjects: k8sProjects ?? [] } : inventory),
    [inventory, storages, k8sClusters, k8sProjects],
  )
}

// Assignment Dialog avec sélection dynamique des ressources
type AssignmentDialogProps = Readonly<{
  open: boolean
  onClose: () => void
  roles: CatalogueRole[]
  users: User[]
  assignments?: Assignment[]
  tenants?: TenantOption[]
  enableTenantMgmt?: boolean
  currentTenantId?: string
  vdcs?: VdcOption[]
  onSave: () => void
  onNotice: (notice: string) => void
  t: Translate
}>

function AssignmentDialog({ open, onClose, roles, users, assignments = [], tenants = [], enableTenantMgmt = false, currentTenantId = 'default', vdcs = [], onSave, onNotice, t }: AssignmentDialogProps) {
  const [user, setUser] = useState<User | null>(null)
  const [roleId, setRoleId] = useState('')
  // Provider view: tenant defaults to the session tenant ('default'), but the
  // operator can pick any enabled tenant — the POST body's tenant_id field is
  // honored only when the session is in the provider tenant (server check).
  const [tenantId, setTenantId] = useState<string>(currentTenantId)
  // Default to "inherit" so a new assignment follows the role's default scope
  // (issue #383). The admin can still pick an explicit override.
  const [scopeType, setScopeType] = useState('inherit')
  const [selectedTargets, setSelectedTargets] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [searchFilter, setSearchFilter] = useState('')
  // Service-desk role (ui#1336): one assignment across the tenants it is published to.
  const [sdAllTenants, setSdAllTenants] = useState(true)
  const [sdTenantIds, setSdTenantIds] = useState<string[]>([])
  const selectedRole = roles.find((r: any) => r.id === roleId) || null
  const serviceDeskMode = enableTenantMgmt && isServiceDeskRole(selectedRole)
  
  // Inventory data
  const [inventory, setInventory] = useState<any>(null)
  const [loadingInventory, setLoadingInventory] = useState(false)

  // Charger l'inventaire quand le dialog s'ouvre
  useEffect(() => {
    if (open && !inventory) {
      setLoadingInventory(true)
      fetch('/api/v1/inventory')
        .then(res => res.json())
        .then(data => setInventory(data.data))
        .catch(() => setError(t('errors.loadingError')))
        .finally(() => setLoadingInventory(false))
    }
  }, [open, inventory])

  // Reset quand le dialog s'ouvre
  useEffect(() => {
    if (open) {
      setUser(null)
      setRoleId('')
      setTenantId(currentTenantId)
      setScopeType('inherit')
      setSelectedTargets([])
      setSearchFilter('')
      setError('')
      setSdAllTenants(true)
      setSdTenantIds([])
    }
  }, [open, currentTenantId])

  // Clear the role when switching to a tenant that forbids it. The Select
  // already hides the option visually, but its state value would still ride
  // along on submit — the backend refuses with a 400, but the UX is
  // confusing because the operator no longer sees the role they "have"
  // selected. Resetting forces a re-pick from the filtered list.
  useEffect(() => {
    if (!roleId) return
    if (tenantId !== 'default' && TENANT_FORBIDDEN_ROLE_IDS.has(roleId)) {
      setRoleId('')
    }
  }, [tenantId, roleId])

  // Provider view: a catalogue role is offered only where it is published
  // (ui#1336); a service-desk role is offered whatever the tenant, it carries
  // its own tenant list.
  const offeredRoles = roles.filter((r: any) =>
    isAssignableToTenant(r, tenantId) &&
    (!enableTenantMgmt || isServiceDeskRole(r) || isAssignableFromDialog(r, tenantId)))

  // vdc options are tenant-scoped — a tenant switch invalidates them, so a
  // 'vdc' selection must not survive a tenant change (it would otherwise
  // leave a blank Select value plus stale targets from the old tenant).
  // Keyed on tenantId only (not scopeType) so picking 'vdc' itself doesn't
  // immediately re-trigger this reset.
  useEffect(() => {
    setScopeType(prev => {
      if (prev !== 'vdc') return prev
      setSelectedTargets([])

      return 'inherit'
    })
  }, [tenantId])

  const inventoryWithStorages = useInventoryWithStorages(open, inventory)

  // Construire les options selon le scope type
  const scopeOptions = useMemo(() => {
    // vDC = sugar over pool; options come from the vDC list, NOT from the
    // inventory guests (an empty vDC must be assignable), so this case must
    // run before the inventory guard inside buildScopeOptions can starve it.
    if (scopeType === 'vdc') {
      return buildVdcScopeOptions(vdcs, tenantId)
    }

    return buildScopeOptions(inventoryWithStorages, scopeType, t)
  }, [inventoryWithStorages, scopeType, vdcs, tenantId, t])

  // Conflict detection: the backend already rejects duplicate grants, but
  // surfacing them client-side lets the operator fix the selection in one pass
  // instead of clicking through error toasts. A different role for the same
  // user is not a conflict (issue #1188). Two shapes to detect:
  //  - `globalAlreadyExists`: same (user, tenant, role) global row exists.
  //  - `duplicateTargets`: per-target list of (scope_type, scope_target) that
  //    are already granted, so we can grey them out in the multi-select.
  const conflict = useMemo(() => {
    if (!user?.id || !roleId || !tenantId) {
      return { globalAlreadyExists: false, duplicateTargets: new Set<string>() }
    }
    const sameRole = assignments.filter((a: any) =>
      a.user.id === user.id && (a.tenant_id || 'default') === tenantId && a.role.id === roleId)
    const dupTargets = new Set<string>()
    let globalDup = false
    for (const a of sameRole) {
      if (a.scope_type === 'global') {
        if (scopeType === 'global') globalDup = true
      } else if (a.scope_type === scopeType && a.scope_target) {
        dupTargets.add(a.scope_target)
      }
    }
    return { globalAlreadyExists: globalDup, duplicateTargets: dupTargets }
  }, [assignments, user, roleId, tenantId, scopeType])

  // Toggle sélection d'un élément (les cibles déjà assignées sont neutralisées
  // pour ne pas re-soumettre une combinaison que le backend refuserait).
  const toggleTarget = (id: string) => {
    if (conflict.duplicateTargets.has(id)) return
    setSelectedTargets(prev =>
      prev.includes(id) ? prev.filter(t => t !== id) : [...prev, id]
    )
  }

  // Sélectionner/Désélectionner tout (ignore les cibles déjà assignées).
  const toggleAll = () => {
    const selectable = scopeOptions.filter((o: any) => !conflict.duplicateTargets.has(o.id))
    if (selectedTargets.length === selectable.length) {
      setSelectedTargets([])
    } else {
      setSelectedTargets(selectable.map((o: any) => o.id))
    }
  }

  // Filtrer les options selon la recherche
  const filteredOptions = useMemo(() => {
    if (!searchFilter.trim()) return scopeOptions
    const search = searchFilter.toLowerCase()


return scopeOptions.filter((o: any) =>
      o.label.toLowerCase().includes(search) ||
      o.sublabel?.toLowerCase().includes(search) ||
      o.id.toLowerCase().includes(search)
    )
  }, [scopeOptions, searchFilter])

  // Sauvegarder (créer une assignation par cible sélectionnée)
  const saveServiceDesk = async () => {
    if (!user) return
    if (!sdAllTenants && sdTenantIds.length === 0) {
      setError(t('rbacPage.catalogue.noTenantSelected'))

      return
    }
    setSaving(true)
    setError('')
    try {
      const res = await fetch('/api/v1/rbac/service-desk-assignments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: user.id, role_id: roleId, all_tenants: sdAllTenants, tenant_ids: sdAllTenants ? [] : sdTenantIds }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data.error || t('common.error'))

        return
      }
      const notice = credentialsResetNotice(data.data, user.email, t)
      if (notice) onNotice(notice)
      onSave()
      onClose()
    } catch {
      setError(t('errors.connectionError'))
    } finally {
      setSaving(false)
    }
  }

  const handleSave = async () => {
    if (!user || !roleId) {
      setError(t('common.error'))
      
return
    }
    if (serviceDeskMode) {
      await saveServiceDesk()

      return
    }

    // global and inherit carry no target — a single assignment is created.
    const scopeHasNoTarget = scopeType === 'global' || scopeType === 'inherit'

    if (!scopeHasNoTarget && selectedTargets.length === 0) {
      setError(t('common.error'))

return
    }

    setSaving(true)
    setError('')

    try {
      const targets = scopeHasNoTarget ? [null] : selectedTargets
      let successCount = 0
      let errors: string[] = []

      for (const target of targets) {
        const res = await fetch('/api/v1/rbac/assignments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: user.id,
            role_id: roleId,
            // 'vdc' is UI sugar (design §3.8b): it stores as scope_type='pool'
            // + the vDC's pvePoolName as target — the wire format and DB never
            // learn about vDCs, only about the pool they're backed by.
            scope_type: scopeType === 'vdc' ? 'pool' : scopeType,
            scope_target: target,
            // tenant_id is honored server-side only when the caller is in the
            // provider tenant. Sending it from any other context is harmless
            // — the route ignores it and falls back to the session tenant.
            ...(enableTenantMgmt ? { tenant_id: tenantId } : {}),
          })
        })

        const data = await res.json()

        if (res.ok) {
          successCount++
        } else {
          errors.push(data.error || t('common.error'))
        }
      }

      if (successCount > 0) {
        onSave()

        if (errors.length === 0) {
          onClose()
        } else {
          setError(`${successCount} / ${errors.length} ${t('common.error')}`)
        }
      } else {
        setError(errors[0] || t('common.error'))
      }
    } catch {
      setError(t('errors.connectionError'))
    } finally {
      setSaving(false)
    }
  }

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'online': case 'running': return 'success'
      case 'offline': case 'stopped': return 'error'
      case 'degraded': case 'paused': return 'warning'
      default: return 'default'
    }
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className='ri-user-add-line' />
        {t('common.add')}
      </DialogTitle>
      <DialogContent>
        {error && <Alert severity='error' sx={{ mb: 2 }}>{error}</Alert>}

        {/* Sélection utilisateur */}
        <Autocomplete
          options={users}
          getOptionLabel={(u: any) => `${u.email}${u.name ? ` (${u.name})` : ''}`}
          value={user}
          onChange={(_, v) => setUser(v)}
          renderInput={p => <TextField {...p} label={t('navigation.users')} required sx={{ mt: 2 }} />}
          renderOption={(props, option: any) => (
            <li {...props} key={option.id}>
              <Box>
                <Typography variant='body2'>{option.email}</Typography>
                {option.name && <Typography variant='caption' sx={{ opacity: 0.6 }}>{option.name}</Typography>}
              </Box>
            </li>
          )}
        />

        {/* Tenant (provider view only) — scopes the assignment to a specific
            membership. Required because a user with memberships in multiple
            tenants can hold a different role in each, and the backend stores
            them as separate RbacUserRole rows keyed on tenantId. */}
        {enableTenantMgmt && !serviceDeskMode && (
          <FormControl fullWidth sx={{ mt: 2 }}>
            <InputLabel>{t('vdc.tenant')}</InputLabel>
            <Select value={tenantId} label={t('vdc.tenant')} onChange={e => setTenantId(e.target.value)}>
              {tenants.map((tn: any) => (
                <MenuItem key={tn.id} value={tn.id}>
                  <Typography variant='body2'>{tn.name}</Typography>
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        )}

        {/* Sélection rôle (filtré par tenant cible : les rôles "global"
            legacy (operator, vm_admin, viewer, vm_user) ne sortent que sur
            le tenant provider pour éviter d'exposer DRS / Site Recovery /
            Network / Resources à un opérateur tenant). */}
        <FormControl fullWidth sx={{ mt: 2 }}>
          <InputLabel>{t('rbac.title')}</InputLabel>
          <Select value={roleId} label={t('rbac.title')} onChange={e => setRoleId(e.target.value)}>
            {offeredRoles.map((r: any) => (
                <MenuItem key={r.id} value={r.id}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <Box sx={{ width: 12, height: 12, borderRadius: '50%', bgcolor: r.color }} />
                    {r.name}
                    {r.is_system && <Chip label={t('rbacPage.systemRole')} size='small' sx={{ height: 18, fontSize: '0.7rem' }} />}
                    {r.audience && r.audience !== 'provider' && (
                      <Chip
                        size='small'
                        variant='outlined'
                        color='primary'
                        icon={<i className={AUDIENCE_ICONS[r.audience as RoleAudience]} style={{ fontSize: 12 }} />}
                        label={t(AUDIENCE_LABEL_KEYS[r.audience as RoleAudience])}
                        sx={{ height: 18, fontSize: '0.7rem' }}
                      />
                    )}
                  </Box>
                </MenuItem>
              ))}
          </Select>
        </FormControl>

        {serviceDeskMode && (
          <Box sx={{ mt: 2 }}>
            <ServiceDeskTargetEditor
              allTenants={sdAllTenants}
              onAllTenantsChange={setSdAllTenants}
              tenantIds={sdTenantIds}
              onTenantIdsChange={setSdTenantIds}
              publishedTenants={publishedTenantOptions(selectedRole, tenants)}
              disabled={saving}
              t={t}
            />
          </Box>
        )}

        {/* Scope: a service-desk assignment always follows the role's default scope. */}
        {!serviceDeskMode && (<>
        {/* Sélection scope type */}
        <FormControl fullWidth sx={{ mt: 2 }}>
          <InputLabel>{t('rbacPage.scope')}</InputLabel>
          <Select
            value={scopeType}
            label={t('rbacPage.scope')}
            onChange={e => { setScopeType(e.target.value); setSelectedTargets([]) }}
          >
            <MenuItem value='inherit'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-links-line' style={{ color: '#10b981' }} />
                <Box>
                  <Typography variant='body2'>{t('rbac.scopes.inherit')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.defaultScope.desc')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='global'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-global-line' style={{ color: '#6366f1' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.globalScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.accessAllResources')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='connection'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-server-line' style={{ color: '#8b5cf6' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.clusterConnection')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToClusters')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='node'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-computer-line' style={{ color: '#f59e0b' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.nodeScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToNodes')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='vm'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-instance-line' style={{ color: '#10b981' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.vmContainer')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToVmsCts')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='tag'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-price-tag-3-line' style={{ color: '#ec4899' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.tagScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToTag')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='pool'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-folder-shared-line' style={{ color: '#14b8a6' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.poolScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToPool')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='storage'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-hard-drive-3-line' style={{ color: '#f97316' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.storageScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToStorage')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            {(inventoryWithStorages?.k8sClusters?.length ?? 0) > 0 && (
              <MenuItem value='k8s_cluster'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <ScopeGlyph icon={KUBERNETES_LOGO} size={16} />
                  <Box>
                    <Typography variant='body2'>{t('rbac.scopes.k8sCluster')}</Typography>
                    <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToK8sCluster')}</Typography>
                  </Box>
                </Box>
              </MenuItem>
            )}
            {(inventoryWithStorages?.k8sProjects?.length ?? 0) > 0 && (
              <MenuItem value='k8s_project'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <ScopeGlyph icon={KUBERNETES_LOGO} size={16} />
                  <Box>
                    <Typography variant='body2'>{t('rbac.scopes.k8sProject')}</Typography>
                    <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToK8sProject')}</Typography>
                  </Box>
                </Box>
              </MenuItem>
            )}
            {buildVdcScopeOptions(vdcs, tenantId).length > 0 && (
              <MenuItem value='vdc'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <i className='ri-cloud-line' style={{ color: '#0ea5e9' }} />
                  <Box>
                    <Typography variant='body2'>{t('rbacPage.vdcScope')}</Typography>
                    <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToVdc')}</Typography>
                  </Box>
                </Box>
              </MenuItem>
            )}
          </Select>
        </FormControl>

        {/* Conflict notices — surface what the backend would refuse before
            the operator clicks Save, so they can fix the selection in one go
            instead of round-tripping through error toasts. */}
        {user && conflict.globalAlreadyExists && (
          <Alert severity='warning' sx={{ mt: 2 }} icon={<i className='ri-error-warning-line' />}>
            {t('rbacPage.duplicateGlobalAssignment', {
              defaultValue: 'This user already has this role on every resource (global) for this tenant.',
            })}
          </Alert>
        )}

        {/* Sélection des ressources */}
        {scopeType !== 'global' && scopeType !== 'inherit' && (
          <Box sx={{ mt: 2 }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2'>
                {t('rbacPage.selectResources')} ({selectedTargets.length}/{scopeOptions.length})
              </Typography>
              <Button size='small' onClick={toggleAll}>
                {selectedTargets.length === scopeOptions.length ? (t('rbacPage.deselectAll')) : (t('rbacPage.selectAll'))}
              </Button>
            </Box>

            {/* Champ de recherche */}
            <TextField
              fullWidth
              size='small'
              placeholder={t('rbacPage.searchResource')}
              value={searchFilter}
              onChange={e => setSearchFilter(e.target.value)}
              sx={{ mb: 1 }}
              slotProps={{ input: {
                startAdornment: <i className='ri-search-line' style={{ marginRight: 8, opacity: 0.5 }} />
              } }}
            />

            {loadingInventory ? (
              <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>{t('rbacPage.loadingInventory')}</Typography>
              </Box>
            ) : scopeOptions.length === 0 ? (
              <Alert severity='warning'>{t('rbacPage.noResourceAvailable')}</Alert>
            ) : filteredOptions.length === 0 ? (
              <Alert severity='info'>{t('rbacPage.noResultsFor', { query: searchFilter })}</Alert>
            ) : (
              <Paper variant='outlined' sx={{ maxHeight: 250, overflow: 'auto' }}>
                <List dense disablePadding>
                  {filteredOptions.map((option: any) => {
                    const alreadyAssigned = conflict.duplicateTargets.has(option.id)
                    return (
                    <ListItem
                      key={option.id}
                      sx={{
                        borderBottom: '1px solid',
                        borderColor: 'divider',
                        cursor: alreadyAssigned ? 'not-allowed' : 'pointer',
                        opacity: alreadyAssigned ? 0.45 : 1,
                        '&:hover': { bgcolor: alreadyAssigned ? undefined : 'action.hover' }
                      }}
                      onClick={() => toggleTarget(option.id)}
                    >
                      <ListItemIcon sx={{ minWidth: 36 }}>
                        <Checkbox
                          checked={selectedTargets.includes(option.id)}
                          size='small'
                          disabled={alreadyAssigned}
                          onClick={e => e.stopPropagation()}
                          onChange={() => toggleTarget(option.id)}
                        />
                      </ListItemIcon>
                      <ListItemIcon sx={{ minWidth: 32 }}>
                        <ScopeGlyph icon={option.icon} size={18} opacity={0.7} />
                      </ListItemIcon>
                      <ListItemText
                        primary={
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <Typography variant='body2' sx={{ fontWeight: 500 }}>{option.label}</Typography>
                            {option.status && (
                              <Chip
                                label={option.status}
                                size='small'
                                color={getStatusColor(option.status) as any}
                                sx={{ height: 18, fontSize: '0.7rem' }}
                              />
                            )}
                            {alreadyAssigned && (
                              <Chip
                                label={t('rbacPage.alreadyAssigned', { defaultValue: 'Already assigned' })}
                                size='small'
                                variant='outlined'
                                sx={{ height: 18, fontSize: '0.7rem' }}
                              />
                            )}
                          </Box>
                        }
                        secondary={option.sublabel}
                      />
                    </ListItem>
                  )})}
                </List>
              </Paper>
            )}
          </Box>
        )}

        {scopeType === 'inherit' && (
          <Alert severity='info' sx={{ mt: 2 }} icon={<i className='ri-links-line' />}>
            {t('rbacPage.defaultScope.desc')}
          </Alert>
        )}

        {scopeType === 'global' && (
          <Alert severity='info' sx={{ mt: 2 }}>
            {/* Translation contains <strong>…</strong> as inline rich text.
                next-intl's `t.rich` substitutes the tag with the React node we
                provide — keeps formatting intent without resorting to HTML
                injection. Tenant context: "all resources" really means "every
                resource the tenant's vDC exposes", because the vDC gate denies
                out-of-scope infra downstream of RBAC. */}
            {t.rich(tenantId === 'default' ? 'rbacPage.userHasRoleOnAll' : 'rbacPage.userHasRoleOnAllVdc', {
              strong: (chunks: any) => <strong>{chunks}</strong>,
            })}
          </Alert>
        )}
        </>)}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button
          variant='contained'
          onClick={handleSave}
          disabled={
            saving ||
            !user ||
            !roleId ||
            (!serviceDeskMode && scopeType === 'global' && conflict.globalAlreadyExists) ||
            (!serviceDeskMode && scopeType !== 'global' && scopeType !== 'inherit' && selectedTargets.length === 0)
          }
        >
          {saving ? t('common.saving') : selectedTargets.length > 1 ? `${t('common.save')} (${selectedTargets.length})` : t('common.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

// Delete Dialog
function DeleteDialog({ open, onClose, title, message, onConfirm, loading, t }: Readonly<{ open: boolean; onClose: () => void; title: string; message: string; onConfirm: () => void; loading: boolean; t: Translate }>) {
  return (
    <Dialog open={open} onClose={onClose}>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent><Typography>{message}</Typography></DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' color='error' onClick={onConfirm} disabled={loading}>{loading ? (t('common.deleting')) : (t('common.delete'))}</Button>
      </DialogActions>
    </Dialog>
  )
}

// Roles Tab
function RolesTab({ roles, categories, onRefresh, t, tenants = [] as TenantOption[], enableTenantMgmt = false, currentTenantId = 'default' }: any) {
  // Only super admins may author or mutate roles — the backend enforces the
  // same rule (POST/PATCH/DELETE /api/v1/rbac/roles). Tenant admins get a
  // read-only surface.
  const { isAdmin: isSuperAdmin } = useRBAC()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [selected, setSelected] = useState<CatalogueRole | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [toDelete, setToDelete] = useState<CatalogueRole | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [connNames, setConnNames] = useState<Record<string, string>>({})

  // Connection id -> name so the default-scope chips show the connection name
  // instead of its opaque id (issue #383). Lighter than the full inventory the
  // dialogs load: the card only needs to resolve connection scopes.
  useEffect(() => {
    let active = true
    fetch('/api/v1/connections?type=pve')
      .then(r => r.json())
      .then(d => {
        if (!active) return
        const map: Record<string, string> = {}
        for (const c of d?.data ?? []) if (c?.id) map[c.id] = c.name || c.id
        setConnNames(map)
      })
      .catch(() => {})

    return () => { active = false }
  }, [])

  // Map permission id -> its category, so a role's permissions can be
  // summarised by area (e.g. "VM 13") instead of listing individual names.
  const permCat = useMemo(() => {
    const m: Record<string, PermissionCategory | undefined> = {}
    for (const cat of categories || []) for (const p of cat.permissions || []) m[p.id] = cat

    return m
  }, [categories])

  const catCounts = useCallback((role: CatalogueRole) => {
    const counts = new Map()
    for (const p of role.permissions) {
      const cat = permCat[p.id]
      const id = cat?.id ?? p.name.split('.')[0]
      const entry = counts.get(id) || { id, label: cat ? t(`rbac.categories.${cat.id}`, { defaultValue: cat.label }) : id, count: 0 }
      entry.count++
      counts.set(id, entry)
    }

    return Array.from(counts.values()).sort((a, b) => b.count - a.count)
  }, [permCat, t])

  const handleDelete = async () => {
    if (!toDelete) return
    setDeleting(true)

    try {
      const res = await fetch(`/api/v1/rbac/roles/${toDelete.id}`, { method: 'DELETE' })
      const data = await res.json()

      if (!res.ok) { setError(data.error); 

return }

      setDeleteOpen(false); onRefresh()
    } catch { setError(t('common.error')) } finally { setDeleting(false) }
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {error && <Alert severity='error' onClose={() => setError('')}>{error}</Alert>}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Typography variant='body2' sx={{ opacity: 0.6 }}>{t('rbacPage.rolesCount', { count: roles.length })}</Typography>
        {isSuperAdmin && (
          <Button variant='contained' size='small' startIcon={<i className='ri-add-line' />} onClick={() => { setSelected(null); setDialogOpen(true) }}>{t('rbacPage.newRole')}</Button>
        )}
      </Box>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 2 }}>
        {roles.map((role: CatalogueRole) => (
          <Paper key={role.id} variant='outlined' sx={{ p: 2, overflow: 'hidden', borderLeft: 4, borderLeftColor: role.color, '&:hover': { bgcolor: 'action.hover' } }}>
            {/* Tinted header band carries the role colour from the left accent
                across the whole header (issue #383 polish). */}
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 1, mt: -2, mx: -2, mb: 0, px: 2, py: 1.5, bgcolor: alpha(role.color, 0.08), borderBottom: '1px solid', borderColor: 'divider' }}>
              <Box sx={{ minWidth: 0 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                  <Typography variant='subtitle1' noWrap sx={{ fontWeight: 600 }}>{role.is_system ? t(`rbac.roles.${role.id}`, { defaultValue: role.name }) : role.name}</Typography>
                  {role.is_system && <Chip label={t('rbacPage.systemRole')} size='small' variant='outlined' sx={{ height: 20, fontSize: '0.7rem', flexShrink: 0 }} />}
                  {role.audience && (
                    <Chip
                      size='small'
                      variant='outlined'
                      color={role.audience === 'provider' ? 'default' : 'primary'}
                      icon={<i className={AUDIENCE_ICONS[role.audience as RoleAudience]} style={{ fontSize: 13 }} />}
                      label={currentTenantId === 'default' ? t(AUDIENCE_LABEL_KEYS[role.audience as RoleAudience]) : t('rbacPage.catalogue.catalogueChip')}
                      sx={{ height: 20, fontSize: '0.7rem', flexShrink: 0 }}
                    />
                  )}
                </Box>
                {/* Always reserve a 2-line (clamped) description block so every
                    card header has the same height, with or without a description. */}
                <Typography
                  variant='body2'
                  sx={{ opacity: 0.6, mt: 0.25, minHeight: 40, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                >
                  {role.is_system ? t(`rbac.roleDesc.${role.id}`, { defaultValue: role.description || '' }) : (role.description || '')}
                </Typography>
              </Box>
              {isSuperAdmin && (role.is_system || role.tenant_id === currentTenantId) && (
                <Box>
                  <Tooltip title={role.is_system ? t('common.view') : t('common.edit')}><IconButton size='small' onClick={() => { setSelected(role); setDialogOpen(true) }}><i className={role.is_system ? 'ri-eye-line' : 'ri-edit-line'} /></IconButton></Tooltip>
                  {!role.is_system && <Tooltip title={t('common.delete')}><IconButton size='small' color='error' onClick={() => { setToDelete(role); setDeleteOpen(true) }}><i className='ri-delete-bin-line' /></IconButton></Tooltip>}
                </Box>
              )}
            </Box>
            {/* Meta line: counts only, no individual permission names. */}
            <Typography variant='caption' noWrap sx={{ display: 'block', opacity: 0.6, mt: 1.5 }}>
              {role.permissions.length} {t('rbacPage.permissions')} &nbsp;·&nbsp; {t('rbacPage.userCount', { count: role.user_count })}
              {enableTenantMgmt && (role.audience === 'service_desk' || role.audience === 'tenant') && (
                <Tooltip title={role.publish_all ? '' : (role.published_tenants || []).map((id: string) => tenants.find((tn: TenantOption) => tn.id === id)?.name || id).join(', ')}>
                  <span>
                    &nbsp;·&nbsp;
                    {role.publish_all
                      ? t('rbacPage.catalogue.publishedToAll')
                      : t('rbacPage.catalogue.publishedTo', { count: (role.published_tenants || []).length })}
                  </span>
                </Tooltip>
              )}
              {enableTenantMgmt && !role.audience && role.published_tenants && role.published_tenants.length > 0 && (
                <Tooltip title={t('rbacPage.catalogue.legacyPublishedHint')}>
                  <span>&nbsp;·&nbsp;{t('rbacPage.catalogue.legacyPublished', { count: role.published_tenants.length })}</span>
                </Tooltip>
              )}
            </Typography>

            {/* Permissions summarised by area (issue #383): "VM 13", "Connection 1". */}
            {role.permissions.length > 0 && (
              <Box sx={{ mt: 1.5 }}>
                <Typography variant='overline' sx={{ display: 'block', opacity: 0.5, fontSize: '0.65rem', letterSpacing: '0.08em', lineHeight: 1.6 }}>
                  {t('rbacPage.permissions')}
                </Typography>
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.25 }}>
                  {catCounts(role).map(c => (
                    <Chip
                      key={c.id}
                      size='small'
                      variant='outlined'
                      icon={<i className={catIcons[c.id] || 'ri-folder-line'} style={{ fontSize: 14 }} />}
                      label={<span>{c.label}&nbsp;<Box component='span' sx={{ fontWeight: 700 }}>{c.count}</Box></span>}
                      sx={{ height: 22, fontSize: '0.72rem' }}
                    />
                  ))}
                </Box>
              </Box>
            )}

            {/* Default scope summary (issue #383): inheriting assignments follow this. */}
            {Array.isArray(role.default_scopes) && role.default_scopes.length > 0 && (
              <Box sx={{ mt: 1.5 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  <i className='ri-links-line' style={{ fontSize: 14, color: '#10b981' }} />
                  <Typography variant='overline' sx={{ opacity: 0.5, fontSize: '0.65rem', letterSpacing: '0.08em', lineHeight: 1.6 }}>
                    {t('rbacPage.defaultScope.title')}
                  </Typography>
                </Box>
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.25 }}>
                  {role.default_scopes.slice(0, 4).map(s => (
                    <Chip
                      key={`${s.scopeType}:${s.scopeTarget}`}
                      size='small'
                      color='primary'
                      variant='outlined'
                      icon={<ScopeGlyph icon={scopeIcons[s.scopeType] || 'ri-price-tag-3-line'} size={14} />}
                      label={formatScopeTarget(connNames, s.scopeType, s.scopeTarget)}
                      sx={{ height: 22, fontSize: '0.72rem' }}
                    />
                  ))}
                  {role.default_scopes.length > 4 && <Chip label={`+${role.default_scopes.length - 4}`} size='small' sx={{ height: 22, fontSize: '0.72rem' }} />}
                </Box>
              </Box>
            )}
          </Paper>
        ))}
      </Box>
      <RoleDialog open={dialogOpen} onClose={() => setDialogOpen(false)} role={selected} categories={categories} onSave={onRefresh} t={t} roles={roles} tenants={tenants} enableTenantMgmt={enableTenantMgmt} />
      <DeleteDialog open={deleteOpen} onClose={() => setDeleteOpen(false)} title={t('rbacPage.deleteRole')} message={t('rbacPage.deleteRoleConfirm', { name: toDelete?.name })} onConfirm={handleDelete} loading={deleting} t={t} />
    </Box>
  )
}

// Assignments Tab avec regroupement par utilisateur/rôle/tenant/scope_type
function AssignmentsTab({ assignments, roles, users, tenants = [] as TenantOption[], enableTenantMgmt = false, currentTenantId = 'default', vdcs = [] as any[], serviceDeskAssignments = [] as ServiceDeskAssignmentWire[], onRefresh, t }: any) {
  const dateLocale = getDateLocale(useLocale())
  const { data: session } = useSession()
  const currentUserId = session?.user?.id
  // pvePoolName -> vDC name, so pool-scoped assignments that are really a
  // vDC (the RBAC UI sugar) render "vDC: <name>" instead of the raw pool.
  const vdcNameByPool = useMemo(() => buildVdcNameByPool(vdcs), [vdcs])
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editDialogOpen, setEditDialogOpen] = useState(false)
  const [toEdit, setToEdit] = useState<any>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [toDelete, setToDelete] = useState<any>(null)
  const [deleting, setDeleting] = useState(false)
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(0)
  const [perPage, setPerPage] = useState(PAGE_SIZES[0])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [sdEdit, setSdEdit] = useState<ServiceDeskAssignmentWire | null>(null)
  const [notice, setNotice] = useState('')

  const toggleUser = (userId: string) => setExpanded(prev => {
    const next = new Set(prev)
    if (next.has(userId)) next.delete(userId)
    else next.add(userId)
    return next
  })

  // Regrouper les assignations par user_id + role_id + tenant_id + scope_type.
  // Including tenant_id in the key keeps per-tenant rows separate in provider
  // view — a user holding tenant_admin on tenant-1 AND tenant_viewer on
  // tenant-2 must show as two rows, not one collapsed entry with mixed targets.
  const groupedAssignments = useMemo(() => {
    const groups = new Map<string, any>()

    assignments.forEach((a: any) => {
      // Provider view: the per-tenant rows of a service-desk assignment are
      // shown once, as the assignment itself (below).
      if (enableTenantMgmt && a.managed_by === 'service_desk') return
      const tenantId = a.tenant_id || 'default'
      const key = `${a.user.id}:${a.role.id}:${tenantId}:${a.scope_type}:${a.managed_by || ''}`

      if (!groups.has(key)) {
        groups.set(key, {
          id: key,
          user: a.user,
          role: a.role,
          tenant_id: tenantId,
          tenant_name: a.tenant_name || null,
          scope_type: a.scope_type,
          scope_targets: [],
          assignments: [],
          granted_at: a.granted_at,
          granted_by_email: a.granted_by_email,
          managed_by: a.managed_by || null,
        })
      }

      const group = groups.get(key)

      if (a.scope_target) {
        group.scope_targets.push(a.scope_target)
      }

      group.assignments.push(a)

      // Garder la date la plus récente
      if (new Date(a.granted_at) > new Date(group.granted_at)) {
        group.granted_at = a.granted_at
        group.granted_by_email = a.granted_by_email
      }
    })

    // One group per service-desk assignment (ui#1336), whatever the number of tenants it reaches.
    const sdGroups = enableTenantMgmt
      ? serviceDeskAssignments.map((sd: ServiceDeskAssignmentWire) => ({
          id: `sd:${sd.id}`,
          user: sd.user,
          role: { ...sd.role, is_system: false },
          tenant_id: '__service_desk__',
          tenant_name: sd.tenants.map(tn => tn.name).join(', '),
          scope_type: 'inherit',
          scope_targets: [],
          assignments: [],
          granted_at: sd.granted_at,
          granted_by_email: sd.granted_by_email,
          sd,
        }))
      : []

    return [...Array.from(groups.values()), ...sdGroups]
  }, [assignments, serviceDeskAssignments, enableTenantMgmt])

  // One table row per user (issue #1188): a user holding several roles
  // unfolds into one sub-row per group instead of repeating the user.
  const userRows = useMemo(() => {
    const byUser = new Map<string, { id: string; user: any; groups: any[] }>()
    for (const group of groupedAssignments) {
      const row = byUser.get(group.user.id)
      if (row) row.groups.push(group)
      else byUser.set(group.user.id, { id: group.user.id, user: group.user, groups: [group] })
    }
    return Array.from(byUser.values())
  }, [groupedAssignments])

  const filtered = useMemo(() => {
    if (!filter) return userRows
    const f = filter.toLowerCase()

    return userRows.filter(row =>
      row.user.email.toLowerCase().includes(f) ||
      row.user.name?.toLowerCase().includes(f) ||
      (enableTenantMgmt && row.groups.some(g => g.tenant_name?.toLowerCase().includes(f)))
    )
  }, [userRows, filter, enableTenantMgmt])

  // All users are available for assignment (a user can have multiple roles)
  const availableUsers = users

  // Supprimer un groupe entier (toutes les assignations du groupe)
  const handleDeleteGroup = async () => {
    if (!toDelete) return
    setDeleting(true)

    try {
      if (toDelete.sd) {
        // The service-desk assignment, and every row it owns, in one call.
        await fetch(`/api/v1/rbac/service-desk-assignments/${toDelete.sd.id}`, { method: 'DELETE' })
      }
      // Supprimer toutes les assignations du groupe
      for (const assignment of toDelete.assignments) {
        await fetch(`/api/v1/rbac/assignments/${assignment.id}`, { method: 'DELETE' })
      }

      setDeleteOpen(false)
      onRefresh()
    } finally { 
      setDeleting(false) 
    }
  }

  const scopeLabels = getScopeLabels(t)
  const k8sClusterNames = useK8sClusterNames()
  const k8sProjectNames = useK8sProjectNames()

  // Formater l'affichage des ressources
  const formatScopeTargets = (row: any) => {
    if (row.scope_type === 'global') {
      return <Typography variant='body2' sx={{ opacity: 0.7 }}>{t('common.all')}</Typography>
    }

    const count = row.scope_targets.length

    if (count === 0) return null

    // Tag/pool: display as colored chips
    if (row.scope_type === 'tag' || row.scope_type === 'pool') {
      const color = row.scope_type === 'tag' ? '#ec4899' : '#14b8a6'
      const icon = row.scope_type === 'tag' ? 'ri-price-tag-3-line' : 'ri-folder-shared-line'

      if (count === 1) {
        const target = row.scope_targets[0]
        const vdcName = row.scope_type === 'pool' ? vdcNameByPool.get(target) : undefined

        return (
          <Chip
            icon={<i className={vdcName ? 'ri-cloud-line' : icon} style={{ fontSize: 14, color: vdcName ? '#0ea5e9' : color }} />}
            label={vdcName ? `vDC: ${vdcName}` : target}
            size='small'
            variant='outlined'
            sx={{ height: 22, fontSize: '0.75rem', borderColor: vdcName ? '#0ea5e9' : color, color: vdcName ? '#0ea5e9' : color }}
          />
        )
      }

      return (
        <Tooltip title={row.scope_targets.map((tgt: string) => row.scope_type === 'pool' && vdcNameByPool.get(tgt) ? `vDC: ${vdcNameByPool.get(tgt)}` : tgt).join(', ')}>
          <Chip
            icon={<i className={icon} style={{ fontSize: 14, color }} />}
            label={`${count} ${row.scope_type === 'tag' ? t('rbacPage.tags') : t('rbacPage.pools')}`}
            size='small'
            variant='outlined'
            sx={{ height: 22, fontSize: '0.75rem', borderColor: color, color }}
          />
        </Tooltip>
      )
    }

    if (count === 1) {
      const target = row.scope_targets[0]

      // Extraire un nom lisible du target
      const parts = target.split(':')
      let displayName = target

      if (row.scope_type === 'vm' && parts.length >= 4) {
        displayName = `${parts[2]}/${parts[3]}`
      } else if ((row.scope_type === 'node' || row.scope_type === 'storage') && parts.length >= 2) {
        displayName = parts[1]
      } else if (row.scope_type === 'k8s_cluster') {
        displayName = k8sClusterNames.get(target) ?? target
      } else if (row.scope_type === 'k8s_project') {
        displayName = k8sProjectNames.get(target) ?? target
      }


return (
        <Tooltip title={target}>
          <Typography variant='body2' sx={{ fontFamily: 'monospace', fontSize: '0.8rem' }}>
            {displayName.length > 20 ? displayName.slice(0, 20) + '...' : displayName}
          </Typography>
        </Tooltip>
      )
    }

    // Plusieurs ressources
    const countLabelKey: Record<string, string> = {
      vm: 'rbacPage.vmsCts',
      node: 'rbac.scopes.node',
      storage: 'rbacPage.storages',
      k8s_cluster: 'rbacPage.k8sClusters',
      k8s_project: 'rbacPage.k8sProjects',
    }

    return (
      <Tooltip title={row.scope_targets.join('\n')}>
        <Chip
          label={`${count} ${t(countLabelKey[row.scope_type] ?? 'rbac.scopes.connection')}`}
          size='small'
          variant='outlined'
          sx={{ height: 22, fontSize: '0.75rem' }}
        />
      </Tooltip>
    )
  }

  const roleChip = (role: any) => (
    <Chip label={role.is_system ? t(`rbac.roles.${role.id}`, { defaultValue: role.name }) : role.name} size='small' sx={{ bgcolor: alpha(role.color, 0.15), color: role.color, fontWeight: 500, height: 24, maxWidth: '100%' }} />
  )

  const tenantChip = (group: any) => {
    if (group.sd) {
      return (
        <Tooltip title={group.tenant_name || t('rbacPage.catalogue.noTenants')}>
          <Chip
            size='small'
            color='primary'
            variant='outlined'
            icon={<i className='ri-customer-service-2-line' style={{ fontSize: 13 }} />}
            label={group.sd.all_tenants
              ? t('rbacPage.catalogue.serviceDeskAllTenantsShort', { count: group.sd.tenants.length })
              : t('rbacPage.catalogue.serviceDeskTenants', { count: group.sd.tenants.length })}
            sx={{ height: 22, fontSize: '0.75rem', maxWidth: '100%' }}
          />
        </Tooltip>
      )
    }
    const isProviderTenant = group.tenant_id === 'default'
    return (
      <Chip
        size='small'
        label={group.tenant_name || group.tenant_id}
        color={isProviderTenant ? 'primary' : 'default'}
        variant={isProviderTenant ? 'filled' : 'outlined'}
        sx={{ height: 22, fontSize: '0.75rem', maxWidth: '100%' }}
      />
    )
  }

  const scopeCell = (scopeType: string) => (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
      <ScopeGlyph icon={scopeIcons[scopeType]} size={14} opacity={0.6} />
      <Typography variant='body2' noWrap>{scopeLabels[scopeType]}</Typography>
    </Box>
  )

  const dateCell = (group: any) => (
    <Typography variant='body2' noWrap sx={{ opacity: 0.7 }}>
      {timeAgo(group.granted_at, t, dateLocale)}
      {group.granted_by_email && ` - ${group.granted_by_email.split('@')[0]}`}
    </Typography>
  )

  // Hide edit/delete for your own assignment — the backend refuses
  // self-modification (see /rbac/assignments routes).
  const actionsCell = (group: any) => {
    if (group.user.id === currentUserId) return null
    // Tenant view: a provider service-desk grant is shown, never changed here.
    if (group.managed_by === 'service_desk') {
      return (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Tooltip title={t('rbacPage.catalogue.serviceDeskManaged')}>
            <Box component='span' aria-label={t('rbacPage.catalogue.serviceDeskChip')} sx={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 30, height: 30, color: 'primary.main' }}>
              <i className='ri-customer-service-2-line' style={{ fontSize: 17 }} />
            </Box>
          </Tooltip>
        </Box>
      )
    }
    return (
    <Box sx={{ display: 'flex', gap: 0, justifyContent: 'flex-end' }}>
      <Tooltip title={t('common.edit')}>
        <IconButton size='small' onClick={() => { if (group.sd) setSdEdit(group.sd); else { setToEdit(group); setEditDialogOpen(true) } }}>
          <i className='ri-edit-line' style={{ fontSize: 16 }} />
        </IconButton>
      </Tooltip>
      <Tooltip title={t('common.delete')}>
        <IconButton size='small' color='error' onClick={() => { setToDelete(group); setDeleteOpen(true) }}>
          <i className='ri-delete-bin-line' style={{ fontSize: 16 }} />
        </IconButton>
      </Tooltip>
    </Box>
    )
  }

  // The cells of one grant group, shared by a single-role user row and by
  // each unfolded sub-row of a multi-role user.
  const groupCells = (group: any) => (
    <>
      <TableCell>{roleChip(group.role)}</TableCell>
      {enableTenantMgmt && <TableCell>{tenantChip(group)}</TableCell>}
      <TableCell>{scopeCell(group.scope_type)}</TableCell>
      <TableCell sx={{ overflow: 'hidden' }}>{formatScopeTargets(group)}</TableCell>
      <TableCell>{dateCell(group)}</TableCell>
      <TableCell align='right'>{actionsCell(group)}</TableCell>
    </>
  )

  // Summary cells of a multi-role user row: what the groups share, the
  // per-group detail lives in the sub-rows.
  const summaryCells = (row: any) => {
    const tenantIds = new Set(row.groups.map((g: any) => g.tenant_id))
    const scopeTypes = new Set(row.groups.map((g: any) => g.scope_type))
    const latest = row.groups.reduce((a: any, b: any) => (new Date(b.granted_at) > new Date(a.granted_at) ? b : a))
    const roleCount = new Set(row.groups.map((g: any) => g.role.id)).size
    return (
      <>
        <TableCell>
          <Chip label={t('rbacPage.rolesCount', { count: roleCount })} size='small' variant='outlined' sx={{ height: 24, fontWeight: 500 }} />
        </TableCell>
        {enableTenantMgmt && (
          <TableCell>
            {tenantIds.size === 1
              ? tenantChip(row.groups[0])
              : <Chip size='small' variant='outlined' label={t('rbacPage.tenantsCount', { count: tenantIds.size })} sx={{ height: 22, fontSize: '0.75rem' }} />}
          </TableCell>
        )}
        <TableCell>{scopeTypes.size === 1 ? scopeCell(row.groups[0].scope_type) : null}</TableCell>
        <TableCell />
        <TableCell>{dateCell(latest)}</TableCell>
        <TableCell />
      </>
    )
  }

  const userCell = (user: any) => (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
      <Box sx={{ width: 24, height: 24, borderRadius: '50%', bgcolor: 'action.hover', color: 'text.secondary', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <i className='ri-user-line' style={{ fontSize: 14 }} />
      </Box>
      <Typography variant='body2' noWrap sx={{ fontWeight: 500, minWidth: 0 }}>
        {user.email}
        {user.name && <Typography component='span' variant='caption' sx={{ opacity: 0.6, ml: 1 }}>({user.name})</Typography>}
      </Typography>
    </Box>
  )

  const { rows: pageRows, page: currentPage } = pageOf(filtered, page, perPage)
  const colCount = enableTenantMgmt ? 8 : 7

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1 }}>
      {notice && <Alert severity='warning' onClose={() => setNotice('')}>{notice}</Alert>}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2 }}>
        <TextField size='small' placeholder={t('common.search')} value={filter} onChange={e => setFilter(e.target.value)} slotProps={{ input: { startAdornment: <i className='ri-search-line' style={{ marginRight: 8, opacity: 0.5 }} /> } }} sx={{ width: 250 }} />
        <Button variant='contained' size='small' startIcon={<i className='ri-user-add-line' />} onClick={() => setDialogOpen(true)} disabled={users.length === 0}>
          {t('common.add')}
        </Button>
      </Box>
      <Box sx={{ flex: 1, minHeight: 300, display: 'flex', flexDirection: 'column' }}>
        <TableContainer sx={{ flex: 1 }}>
          <Table size='small' sx={{ tableLayout: 'fixed', '& td, & th': { height: 44, py: 0.5 } }}>
            <TableHead>
              <TableRow sx={{ '& th': { bgcolor: 'action.hover', fontWeight: 500, height: 40 } }}>
                <TableCell padding='none' sx={{ width: 36 }} />
                <TableCell>{t('navigation.users')}</TableCell>
                <TableCell sx={{ width: 160 }}>{t('rbac.title')}</TableCell>
                {enableTenantMgmt && <TableCell sx={{ width: 160 }}>{t('vdc.tenant')}</TableCell>}
                <TableCell sx={{ width: 160 }}>{t('rbacPage.scope')}</TableCell>
                <TableCell sx={{ width: '22%' }}>{t('navigation.resources')}</TableCell>
                <TableCell sx={{ width: 170 }}>{t('common.date')}</TableCell>
                <TableCell sx={{ width: 90 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {pageRows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={colCount} align='center' sx={{ opacity: 0.6 }}>
                    {filter ? t('common.noResults') : t('common.noData')}
                  </TableCell>
                </TableRow>
              )}
              {pageRows.map((row: any) => {
                const multi = row.groups.length > 1
                const isExpanded = multi && expanded.has(row.id)
                return (
                  <Fragment key={row.id}>
                    <TableRow
                      hover
                      onClick={multi ? () => toggleUser(row.id) : undefined}
                      sx={{ cursor: multi ? 'pointer' : undefined }}
                    >
                      <TableCell padding='none' align='center'>
                        {multi && <i className={isExpanded ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} style={{ fontSize: 18, opacity: 0.7 }} />}
                      </TableCell>
                      <TableCell>{userCell(row.user)}</TableCell>
                      {multi ? summaryCells(row) : groupCells(row.groups[0])}
                    </TableRow>
                    {isExpanded && row.groups.map((group: any) => (
                      <TableRow key={group.id} sx={{ bgcolor: 'action.hover' }}>
                        <TableCell padding='none' />
                        <TableCell />
                        {groupCells(group)}
                      </TableRow>
                    ))}
                  </Fragment>
                )
              })}
            </TableBody>
          </Table>
        </TableContainer>
        {filtered.length > PAGE_SIZES[0] && (
          <TablePagination
            component='div'
            count={filtered.length}
            page={currentPage}
            onPageChange={(_e, p) => setPage(p)}
            rowsPerPage={perPage}
            onRowsPerPageChange={e => { setPerPage(Number(e.target.value)); setPage(0) }}
            rowsPerPageOptions={PAGE_SIZES}
            labelRowsPerPage={t('common.rowsPerPage')}
            sx={STICKY_PAGER_SX}
          />
        )}
      </Box>
      <AssignmentDialog open={dialogOpen} onClose={() => setDialogOpen(false)} roles={roles} users={availableUsers} assignments={assignments} tenants={tenants} enableTenantMgmt={enableTenantMgmt} currentTenantId={currentTenantId} vdcs={vdcs} onSave={onRefresh} onNotice={setNotice} t={t} />
      <ServiceDeskEditDialog
        open={sdEdit !== null}
        assignment={sdEdit}
        publishedTenants={publishedTenantOptions(roles.find((r: any) => r.id === sdEdit?.role.id), tenants)}
        onClose={() => setSdEdit(null)}
        onSaved={onRefresh}
        t={t}
      />
      <EditAssignmentDialog open={editDialogOpen} onClose={() => setEditDialogOpen(false)} assignmentGroup={toEdit} roles={roles} enableTenantMgmt={enableTenantMgmt} vdcs={vdcs} onSave={onRefresh} t={t} />
      <DeleteDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t('rbacPage.revokeAssignments')}
        message={t('rbacPage.revokeRoleFrom', { role: toDelete?.role?.name, user: toDelete?.user?.email }) + (toDelete?.scope_targets?.length > 1 ? ` (${t('rbacPage.resourcesCount', { count: toDelete.scope_targets.length })})` : '')}
        onConfirm={handleDeleteGroup}
        loading={deleting}
        t={t}
      />
    </Box>
  )
}

// Edit Assignment Dialog avec multi-sélection (travaille sur un groupe d'assignations)
type EditAssignmentDialogProps = Readonly<{
  open: boolean
  onClose: () => void
  assignmentGroup: AssignmentGroup | null
  roles: CatalogueRole[]
  enableTenantMgmt?: boolean
  vdcs?: VdcOption[]
  onSave: () => void
  t: Translate
}>

function EditAssignmentDialog({ open, onClose, assignmentGroup, roles, enableTenantMgmt = false, vdcs = [], onSave, t }: EditAssignmentDialogProps) {
  const [roleId, setRoleId] = useState('')
  const [scopeType, setScopeType] = useState('global')
  const [selectedTargets, setSelectedTargets] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [searchFilter, setSearchFilter] = useState('')

  // pvePoolName -> vDC name, used both to reopen a vDC-backed pool assignment
  // as the 'vdc' pseudo-scope below and to gate the 'vdc' MenuItem.
  const vdcNameByPool = useMemo(() => buildVdcNameByPool(vdcs), [vdcs])
  // Read the LATEST map from the init effect without depending on it — the
  // vdcs fetch is async and can resolve after the operator has already
  // opened the dialog and started editing; depending on vdcNameByPool would
  // re-fire the init effect and wipe their in-progress role/target changes.
  const vdcNameByPoolRef = useRef(vdcNameByPool)
  vdcNameByPoolRef.current = vdcNameByPool
  
  // Inventory data
  const [inventory, setInventory] = useState<any>(null)
  const [loadingInventory, setLoadingInventory] = useState(false)

  // Charger l'inventaire quand le dialog s'ouvre
  useEffect(() => {
    if (open && !inventory) {
      setLoadingInventory(true)
      fetch('/api/v1/inventory')
        .then(res => res.json())
        .then(data => setInventory(data.data))
        .catch(() => setError(t('errors.loadingError')))
        .finally(() => setLoadingInventory(false))
    }
  }, [open, inventory])

  // Initialiser les valeurs quand le groupe change
  useEffect(() => {
    if (assignmentGroup && open) {
      setRoleId(assignmentGroup.role.id)
      // Existing pool assignments whose every target is a vDC pool reopen as
      // the "vDC" pseudo-scope (pure display — the wire type stays 'pool').
      // Accepted tradeoff: if the dialog opens before the vdcs fetch
      // resolves, an all-vDC pool assignment initially shows as 'pool' —
      // pure display sugar, degrades gracefully, and avoids a re-init here
      // (via a vdcNameByPool dependency) that could clobber in-progress edits.
      const initialScopeType =
        assignmentGroup.scope_type === 'pool' &&
        assignmentGroup.scope_targets.length > 0 &&
        assignmentGroup.scope_targets.every((tgt: string) => vdcNameByPoolRef.current.has(tgt))
          ? 'vdc'
          : assignmentGroup.scope_type
      setScopeType(initialScopeType)
      setSelectedTargets(assignmentGroup.scope_targets || [])
      setSearchFilter('')
      setError('')
    }
  }, [assignmentGroup, open])

  const inventoryWithStorages = useInventoryWithStorages(open, inventory)

  // Construire les options selon le scope type
  const scopeOptions = useMemo(() => {
    // vDC = sugar over pool; options come from the vDC list, NOT from the
    // inventory guests (an empty vDC must be assignable), so this case must
    // run before the inventory guard inside buildScopeOptions can starve it.
    if (scopeType === 'vdc') {
      return buildVdcScopeOptions(vdcs, assignmentGroup?.tenant_id || 'default')
    }

    return buildScopeOptions(inventoryWithStorages, scopeType, t)
  }, [inventoryWithStorages, scopeType, vdcs, assignmentGroup, t])

  // Toggle sélection d'un élément
  const toggleTarget = (id: string) => {
    setSelectedTargets(prev =>
      prev.includes(id) ? prev.filter(t => t !== id) : [...prev, id]
    )
  }

  // Sélectionner/Désélectionner tout
  const toggleAll = () => {
    if (selectedTargets.length === scopeOptions.length) {
      setSelectedTargets([])
    } else {
      setSelectedTargets(scopeOptions.map((o: any) => o.id))
    }
  }

  // Filtrer les options selon la recherche
  const filteredOptions = useMemo(() => {
    if (!searchFilter.trim()) return scopeOptions
    const search = searchFilter.toLowerCase()

    
return scopeOptions.filter((o: any) => 
      o.label.toLowerCase().includes(search) || 
      o.sublabel?.toLowerCase().includes(search) ||
      o.id.toLowerCase().includes(search)
    )
  }, [scopeOptions, searchFilter])

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'online': case 'running': return 'success'
      case 'offline': case 'stopped': return 'error'
      case 'degraded': case 'paused': return 'warning'
      default: return 'default'
    }
  }

  const handleSave = async () => {
    if (!assignmentGroup) return
    if (!roleId) {
      setError(t('common.error'))

return
    }

    // global and inherit carry no target (issue #383); only truly scoped types
    // require a selection.
    const noTarget = scopeType === 'global' || scopeType === 'inherit'
    const wasNoTarget = assignmentGroup.scope_type === 'global' || assignmentGroup.scope_type === 'inherit'

    if (!noTarget && selectedTargets.length === 0) {
      setError(t('common.error'))

return
    }

    setSaving(true)
    setError('')

    try {
      const originalTargets = new Set<string>(assignmentGroup.scope_targets || [])
      const newTargets = noTarget ? new Set<string>() : new Set(selectedTargets)
      
      // Calculer les différences
      const toAdd = [...newTargets].filter(t => !originalTargets.has(t))
      const toRemove = [...originalTargets].filter(t => !newTargets.has(t))
      const toKeep = [...originalTargets].filter(t => newTargets.has(t))
      
      let errors: string[] = []

      // Supprimer les assignations qui ne sont plus sélectionnées
      for (const target of toRemove) {
        const assignment = assignmentGroup.assignments.find((a: any) => a.scope_target === target)

        if (assignment) {
          const res = await fetch(`/api/v1/rbac/assignments/${assignment.id}`, { method: 'DELETE' })

          if (!res.ok) {
            errors.push(`${t('errors.deleteError')} ${target}`)
          }
        }
      }

      // Mettre à jour le rôle des assignations conservées si changé
      if (roleId !== assignmentGroup.role.id) {
        // No-target scope (global/inherit), unchanged type: update the single
        // assignment directly (no targets to iterate).
        if (noTarget && assignmentGroup.scope_type === scopeType) {
          for (const assignment of assignmentGroup.assignments) {
            const res = await fetch(`/api/v1/rbac/assignments/${assignment.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ role_id: roleId })
            })

            if (!res.ok) {
              errors.push(t('errors.updateError'))
            }
          }
        }

        // Scoped: update assignments whose targets are kept
        for (const target of toKeep) {
          const assignment = assignmentGroup.assignments.find((a: any) => a.scope_target === target)

          if (assignment) {
            const res = await fetch(`/api/v1/rbac/assignments/${assignment.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ role_id: roleId })
            })

            if (!res.ok) {
              errors.push(`${t('errors.updateError')} ${target}`)
            }
          }
        }
      }

      // Créer les nouvelles assignations. tenant_id is forwarded in provider
      // view so the re-created rows land in the same tenant as the assignment
      // group being edited — without it the POST defaults to the session
      // tenant and the operator would silently move a tenant-1 assignment to
      // `default` while editing it.
      const tenantPayload = enableTenantMgmt && assignmentGroup?.tenant_id
        ? { tenant_id: assignmentGroup.tenant_id }
        : {}

      for (const target of toAdd) {
        const res = await fetch('/api/v1/rbac/assignments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: assignmentGroup.user.id,
            role_id: roleId,
            // 'vdc' is UI sugar (design §3.8b): stored as scope_type='pool' +
            // the vDC's pvePoolName target.
            scope_type: scopeType === 'vdc' ? 'pool' : scopeType,
            scope_target: target,
            ...tenantPayload,
          })
        })

        if (!res.ok) {
          const data = await res.json()

          errors.push(data.error || `${t('errors.addError')} ${target}`)
        }
      }

      // Cas spécial: passage vers un scope sans cible (global ou inherit) depuis
      // un scope différent. Supprime tout et crée une seule assignation.
      if (noTarget && assignmentGroup.scope_type !== scopeType) {
        for (const assignment of assignmentGroup.assignments) {
          await fetch(`/api/v1/rbac/assignments/${assignment.id}`, { method: 'DELETE' })
        }

        const res = await fetch('/api/v1/rbac/assignments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: assignmentGroup.user.id,
            role_id: roleId,
            scope_type: scopeType,
            scope_target: null,
            ...tenantPayload,
          })
        })

        if (!res.ok) {
          const data = await res.json()

          errors.push(data.error || t('errors.addError'))
        }
      }

      // Cas spécial: passage d'un scope sans cible vers un scope spécifique
      if (!noTarget && wasNoTarget) {
        // Supprimer l'assignation sans cible
        for (const assignment of assignmentGroup.assignments) {
          await fetch(`/api/v1/rbac/assignments/${assignment.id}`, { method: 'DELETE' })
        }

        // Les nouvelles ont déjà été créées dans toAdd
      }

      onSave()

      if (errors.length === 0) {
        onClose()
      } else {
        setError(`${errors.length} ${t('common.error')}`)
      }
    } catch {
      setError(t('errors.connectionError'))
    } finally {
      setSaving(false)
    }
  }

  if (!assignmentGroup) return null

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className='ri-edit-line' />
        {t('common.edit')}
      </DialogTitle>
      <DialogContent>
        {error && <Alert severity='error' sx={{ mb: 2 }}>{error}</Alert>}

        <TextField fullWidth label={t('navigation.users')} value={assignmentGroup?.user?.email || ''} disabled sx={{ mt: 2 }} />

        {/* Tenant context (read-only). Showing it explicitly avoids the silent
            mistake of editing the "wrong" row when a user holds the same role
            in multiple tenants. The assignment's tenant cannot change in
            place — moving requires a delete + recreate. */}
        {enableTenantMgmt && assignmentGroup?.tenant_id && (
          <TextField
            fullWidth
            label={t('vdc.tenant')}
            value={assignmentGroup.tenant_name || assignmentGroup.tenant_id}
            disabled
            sx={{ mt: 2 }}
          />
        )}

        <FormControl fullWidth sx={{ mt: 2 }}>
          <InputLabel>{t('rbac.title')}</InputLabel>
          <Select value={roleId} label={t('rbac.title')} onChange={e => setRoleId(e.target.value)}>
            {roles
              .filter((r: any) => isAssignableToTenant(r, assignmentGroup?.tenant_id || 'default'))
              .map((r: any) => (
                <MenuItem key={r.id} value={r.id}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <Box sx={{ width: 12, height: 12, borderRadius: '50%', bgcolor: r.color }} />
                    {r.name}
                    {r.is_system && <Chip label={t('rbacPage.systemRole')} size='small' sx={{ height: 18, fontSize: '0.7rem' }} />}
                  </Box>
                </MenuItem>
              ))}
          </Select>
        </FormControl>

        <FormControl fullWidth sx={{ mt: 2 }}>
          <InputLabel>{t('rbacPage.scope')}</InputLabel>
          <Select
            value={scopeType}
            label={t('rbacPage.scope')}
            onChange={e => {
              setScopeType(e.target.value)
              setSelectedTargets([])
            }}
          >
            <MenuItem value='inherit'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-links-line' style={{ color: '#10b981' }} />
                <Box>
                  <Typography variant='body2'>{t('rbac.scopes.inherit')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.defaultScope.desc')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='global'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-global-line' style={{ color: '#6366f1' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.globalScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.accessAllResources')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='connection'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-server-line' style={{ color: '#8b5cf6' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.clusterConnection')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToClusters')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='node'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-computer-line' style={{ color: '#f59e0b' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.nodeScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToNodes')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='vm'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-instance-line' style={{ color: '#10b981' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.vmContainer')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToVmsCts')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='tag'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-price-tag-3-line' style={{ color: '#ec4899' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.tagScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToTag')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='pool'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-folder-shared-line' style={{ color: '#14b8a6' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.poolScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToPool')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            <MenuItem value='storage'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className='ri-hard-drive-3-line' style={{ color: '#f97316' }} />
                <Box>
                  <Typography variant='body2'>{t('rbacPage.storageScope')}</Typography>
                  <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToStorage')}</Typography>
                </Box>
              </Box>
            </MenuItem>
            {(inventoryWithStorages?.k8sClusters?.length ?? 0) > 0 && (
              <MenuItem value='k8s_cluster'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <ScopeGlyph icon={KUBERNETES_LOGO} size={16} />
                  <Box>
                    <Typography variant='body2'>{t('rbac.scopes.k8sCluster')}</Typography>
                    <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToK8sCluster')}</Typography>
                  </Box>
                </Box>
              </MenuItem>
            )}
            {(inventoryWithStorages?.k8sProjects?.length ?? 0) > 0 && (
              <MenuItem value='k8s_project'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <ScopeGlyph icon={KUBERNETES_LOGO} size={16} />
                  <Box>
                    <Typography variant='body2'>{t('rbac.scopes.k8sProject')}</Typography>
                    <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToK8sProject')}</Typography>
                  </Box>
                </Box>
              </MenuItem>
            )}
            {buildVdcScopeOptions(vdcs, assignmentGroup?.tenant_id || 'default').length > 0 && (
              <MenuItem value='vdc'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <i className='ri-cloud-line' style={{ color: '#0ea5e9' }} />
                  <Box>
                    <Typography variant='body2'>{t('rbacPage.vdcScope')}</Typography>
                    <Typography variant='caption' sx={{ opacity: 0.6 }}>{t('rbacPage.limitedToVdc')}</Typography>
                  </Box>
                </Box>
              </MenuItem>
            )}
          </Select>
        </FormControl>

        {/* Sélection des ressources (multi-sélection) */}
        {scopeType !== 'global' && scopeType !== 'inherit' && (
          <Box sx={{ mt: 2 }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
              <Typography variant='subtitle2'>
                {t('rbacPage.selectResources')} ({selectedTargets.length}/{scopeOptions.length})
              </Typography>
              <Button size='small' onClick={toggleAll}>
                {selectedTargets.length === scopeOptions.length ? (t('rbacPage.deselectAll')) : (t('rbacPage.selectAll'))}
              </Button>
            </Box>

            {/* Champ de recherche */}
            <TextField
              fullWidth
              size='small'
              placeholder={t('rbacPage.searchResource')}
              value={searchFilter}
              onChange={e => setSearchFilter(e.target.value)}
              sx={{ mb: 1 }}
              slotProps={{ input: {
                startAdornment: <i className='ri-search-line' style={{ marginRight: 8, opacity: 0.5 }} />
              } }}
            />
            
            {loadingInventory ? (
              <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
                <Typography variant='body2' sx={{ opacity: 0.6 }}>{t('rbacPage.loadingInventory')}</Typography>
              </Box>
            ) : scopeOptions.length === 0 ? (
              <Alert severity='warning'>{t('rbacPage.noResourceAvailable')}</Alert>
            ) : filteredOptions.length === 0 ? (
              <Alert severity='info'>{t('rbacPage.noResultsFor', { query: searchFilter })}</Alert>
            ) : (
              <Paper variant='outlined' sx={{ maxHeight: 250, overflow: 'auto' }}>
                <List dense disablePadding>
                  {filteredOptions.map((option: any) => (
                    <ListItem 
                      key={option.id} 
                      sx={{ 
                        borderBottom: '1px solid', 
                        borderColor: 'divider',
                        cursor: 'pointer',
                        '&:hover': { bgcolor: 'action.hover' }
                      }}
                      onClick={() => toggleTarget(option.id)}
                    >
                      <ListItemIcon sx={{ minWidth: 36 }}>
                        <Checkbox 
                          checked={selectedTargets.includes(option.id)} 
                          size='small'
                          onClick={e => e.stopPropagation()}
                          onChange={() => toggleTarget(option.id)}
                        />
                      </ListItemIcon>
                      <ListItemIcon sx={{ minWidth: 32 }}>
                        <ScopeGlyph icon={option.icon} size={18} opacity={0.7} />
                      </ListItemIcon>
                      <ListItemText
                        primary={
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <Typography variant='body2' sx={{ fontWeight: 500 }}>{option.label}</Typography>
                            {option.status && (
                              <Chip
                                label={option.status}
                                size='small'
                                color={getStatusColor(option.status) as any}
                                sx={{ height: 18, fontSize: '0.7rem' }}
                              />
                            )}
                          </Box>
                        }
                        secondary={option.sublabel}
                      />
                    </ListItem>
                  ))}
                </List>
              </Paper>
            )}
          </Box>
        )}

        {scopeType === 'global' && (
          <Alert severity='info' sx={{ mt: 2 }}>
            {t.rich(
              (assignmentGroup?.tenant_id || 'default') === 'default'
                ? 'rbacPage.userHasRoleOnAll'
                : 'rbacPage.userHasRoleOnAllVdc',
              { strong: (chunks: any) => <strong>{chunks}</strong> },
            )}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button
          variant='contained'
          onClick={handleSave}
          disabled={saving || !roleId || (scopeType !== 'global' && scopeType !== 'inherit' && selectedTargets.length === 0)}
        >
          {saving ? (t('common.saving')) : (t('common.save'))}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

// Main Page
export default function RBACPage() {
  const { data: session } = useSession()
  const t = useTranslations()
  const { hasFeature } = useLicense()

  // Cross-tenant management on the Assignments tab mirrors /security/users:
  // visible only when the Enterprise multi-tenancy feature is enabled AND the
  // operator is in the provider tenant. Community editions and tenant-scoped
  // sessions stay on the single-tenant flow.
  const showTenants = hasFeature(Features.MULTI_TENANCY)
  const isInDefaultTenant = (session?.user?.tenantId || 'default') === 'default'
  const enableTenantMgmt = showTenants && isInDefaultTenant
  const currentTenantId = session?.user?.tenantId || 'default'

  const [tab, setTab] = useState(0)
  const [roles, setRoles] = useState<CatalogueRole[]>([])
  const [permissions, setPermissions] = useState<Permission[]>([])
  const [categories, setCategories] = useState<PermissionCategory[]>([])
  const [assignments, setAssignments] = useState<Assignment[]>([])
  const [users, setUsers] = useState<User[]>([])
  const [tenants, setTenants] = useState<Array<{ id: string; name: string }>>([])
  const [serviceDeskAssignments, setServiceDeskAssignments] = useState<ServiceDeskAssignmentWire[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  // vDCs for the "vDC" assignment scope (sugar over pool). Provider admins
  // get every tenant's vDCs; a tenant-scoped admin gets 403 on the admin
  // endpoint and falls back to their own tenant's list. Errors degrade to
  // [] — the vDC scope option simply doesn't show.
  const [vdcs, setVdcs] = useState<any[]>([])

  useEffect(() => {
    const url = enableTenantMgmt ? '/api/v1/admin/vdcs' : '/api/v1/vdcs'
    fetch(url)
      .then(res => (res.ok ? res.json() : { data: [] }))
      .then(data => setVdcs(Array.isArray(data?.data) ? data.data : []))
      .catch(() => setVdcs([]))
  }, [enableTenantMgmt])

  const { setPageInfo } = usePageTitle()

  useEffect(() => {
    setPageInfo(t('rbac.title'), t('navigation.rbacRoles'), 'ri-lock-2-line')

return () => setPageInfo('', '', '')
  }, [setPageInfo, t])

  const loadData = useCallback(async () => {
    setLoading(true); setError('')

    try {
      // Tenants are only loaded from the provider view — /api/v1/tenants
      // is gated server-side by requireProviderTenant; calling it from any
      // other context would return 403 and noise the console.
      const requests: Promise<Response>[] = [
        fetch('/api/v1/rbac/roles'),
        fetch('/api/v1/rbac/permissions'),
        fetch('/api/v1/rbac/assignments'),
        fetch('/api/v1/users'),
      ]
      if (enableTenantMgmt) {
        requests.push(fetch('/api/v1/tenants'), fetch('/api/v1/rbac/service-desk-assignments'))
      }

      const responses = await Promise.all(requests)
      const [rolesRes, permsRes, assignRes, usersRes, tenantsRes, sdRes] = responses
      const payloads = await Promise.all(responses.map(r => r.json().catch(() => ({}))))
      const [rolesData, permsData, assignData, usersData, tenantsData, sdData] = payloads

      if (rolesRes.ok) setRoles(rolesData.data || [])
      if (permsRes.ok) { setPermissions(permsData.data || []); setCategories(permsData.categories || []) }
      if (assignRes.ok) setAssignments(assignData.data || [])
      if (usersRes.ok) setUsers(usersData.data || [])
      if (enableTenantMgmt && tenantsRes?.ok) setTenants(tenantsData?.data || [])
      setServiceDeskAssignments(enableTenantMgmt && sdRes?.ok ? sdData?.data || [] : [])
    } catch (e) { setError(t('errors.loadingError')) } finally { setLoading(false) }
  }, [t, enableTenantMgmt])

  useEffect(() => { void loadData() }, [loadData])

  return (
    <EnterpriseGuard requiredFeature={Features.RBAC} featureName="RBAC">
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1 }}>
        {error && <Alert severity='error'>{error}</Alert>}
        <Card variant='outlined' sx={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
          <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ borderBottom: 1, borderColor: 'divider' }}>
            <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><i className='ri-user-settings-line' />{t('rbacPage.assignments')}<Chip label={assignments.length} size='small' sx={{ height: 18 }} /></Box>} />
            <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><i className='ri-shield-keyhole-line' />{t('rbacPage.roles')}<Chip label={roles.length} size='small' sx={{ height: 18 }} /></Box>} />
            <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><i className='ri-key-line' />{t('rbacPage.permissionsTab')}<Chip label={permissions.length} size='small' sx={{ height: 18 }} /></Box>} />
          </Tabs>
        <CardContent sx={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
          {loading ? <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, p: 2 }}><CardsSkeleton count={3} columns={3} /><TableSkeleton rows={4} columns={5} /></Box> : (
            <>
              {tab === 0 && <AssignmentsTab assignments={assignments} roles={roles} users={users} tenants={tenants} enableTenantMgmt={enableTenantMgmt} currentTenantId={currentTenantId} vdcs={vdcs} serviceDeskAssignments={serviceDeskAssignments} onRefresh={loadData} t={t} />}
              {tab === 1 && <RolesTab roles={roles} categories={categories} onRefresh={loadData} t={t} tenants={tenants} enableTenantMgmt={enableTenantMgmt} currentTenantId={currentTenantId} />}
              {tab === 2 && (
                <Box>
                  <Typography variant='body2' sx={{ mb: 2, opacity: 0.6 }}>{t('rbacPage.permissionsAvailable', { count: permissions.length, categories: categories.length })}</Typography>
                  {categories.map(cat => (
                    <Paper key={cat.id} variant='outlined' sx={{ mb: 2 }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 2, py: 1.5, bgcolor: 'action.hover' }}>
                        <i className={catIcons[cat.id] || 'ri-folder-line'} />
                        <Typography variant='subtitle2'>{t(`rbac.categories.${cat.id}`, { defaultValue: cat.label })}</Typography>
                        <Chip label={cat.permissions.length} size='small' sx={{ height: 18 }} />
                      </Box>
                      <Divider />
                      <Box sx={{ p: 1.5, display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                        {cat.permissions.map(p => (
                          <Tooltip key={p.id} title={t(`rbac.permDesc.${p.id}`, { defaultValue: p.description })}>
                            <Chip label={p.name} size='small' variant='outlined' color={p.is_dangerous ? 'warning' : 'default'} icon={p.is_dangerous ? <i className='ri-alert-line' style={{ fontSize: 14 }} /> : undefined} />
                          </Tooltip>
                        ))}
                      </Box>
                    </Paper>
                  ))}
                </Box>
              )}
            </>
          )}
        </CardContent>
        </Card>
      </Box>
    </EnterpriseGuard>
  )
}