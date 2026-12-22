'use client'

import { useEffect, useState, useMemo } from 'react'

import { useRouter } from 'next/navigation'

import { useSession } from 'next-auth/react'

import { federatedSignOut } from '@/lib/auth/federatedSignOut'
import { useBranding } from '@/contexts/BrandingContext'
import {
  Avatar,
  Badge,
  Box,
  Chip,
  CircularProgress,
  Divider,
  IconButton,
  ListItemIcon,
  Menu,
  MenuItem,
  Tooltip,
  Typography
} from '@mui/material'

// i18n
import { useTranslations } from 'next-intl'
import { drsReasonText } from '@/components/automation/drs/drsReason'

import { useLocale } from '@/contexts/LocaleContext'
import { localeCountryCodes } from '@/i18n/config'
import { CountryFlag } from '@/components/ui/CountryFlag'
import { connectionClonedNotification, leaseNotificationMessage } from '@/components/settings/licenseNotifications'

// Materio settings hook (theme, mode, etc.)
import { useSettings } from '@core/hooks/useSettings'

// Theme Dropdown
import ThemeDropdown from '@components/layout/shared/ThemeDropdown'

// AI Chat Drawer
import AIChatWidget from '@components/layout/shared/AIChatWidget'

// Tasks Dropdown
import TasksDropdown from '@components/layout/shared/TasksDropdown'

// About Dialog

// What's New Dialog
import WhatsNewDialog, { useWhatsNew } from '@components/dialogs/WhatsNewDialog'

// Command Palette
import CommandPalette from '@components/layout/shared/CommandPalette'

// Tenant Switcher
import TenantSwitcher from '@components/layout/shared/TenantSwitcher'

// vDC context switcher (IaaS tenants with several vDCs)
import VdcSwitcher from '@components/layout/shared/VdcSwitcher'

// Page Title Context
import { usePageTitle } from '@/contexts/PageTitleContext'

// License Context
import { useLicense, Features } from '@/contexts/LicenseContext'

// RBAC Context
import { useRBAC } from '@/contexts/RBACContext'

// Tenant Context
import { useTenant } from '@/contexts/TenantContext'

import { useActiveAlerts, useVersionCheck, useOrchestratorHealth, useHaClusterHealth } from '@/hooks/useNavbarNotifications'
import { getAlertIcon, severityLabelKey } from '@/lib/alerts/bellAlertStyle'
import { useDRSRecommendations, useDRSSettings } from '@/hooks/useDRS'
import { useAlertsSummary } from '@/hooks/useAlerts'
import { useHaConfig } from '@/components/settings/ha/useHaConfig'
import { useProxCenterTasks } from '@/contexts/ProxCenterTasksContext'
import { reportBellItems } from '@/lib/compliance/report/reportBellItems'
import { triggerUrlDownload } from '@/components/compliance/frameworksTab.helpers'
import ReportBellRow from '@components/layout/shared/ReportBellRow'

// Version config

// GitHub Stars badge
function GitHubStars() {
  const [stars, setStars] = useState(null)
  const { offline, loading } = useLicense()

  // Not before the license status is known: `offline` defaults to false
  // while it loads, which would let an air-gapped browser call GitHub once.
  useEffect(() => {
    if (loading || offline) return
    fetch('https://api.github.com/repos/adminsyspro/proxcenter-ui', { next: { revalidate: 3600 } })
      .then(r => r.ok ? r.json() : null)
      .then(data => { if (data?.stargazers_count != null) setStars(data.stargazers_count) })
      .catch(() => {})
  }, [loading, offline])

  // Air-gapped instance: the browser cannot reach GitHub either, hide the
  // badge instead of showing "--" forever (and render nothing while loading).
  if (loading || offline) return null
  if (stars === null) return <span style={{ fontSize: '0.75rem' }}>--</span>

  const formatted = stars >= 1000 ? `${(stars / 1000).toFixed(1)}k` : String(stars)

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: '0.75rem' }}>
      {formatted}
      <i className='ri-star-fill' style={{ fontSize: 12, color: '#f59e0b' }} />
    </span>
  )
}

// Fonction pour obtenir les initiales
const getInitials = (name, email) => {
  if (name) {
    const parts = name.split(' ')

    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase()
    }

    
return name.substring(0, 2).toUpperCase()
  }

  if (email) {
    return email.substring(0, 2).toUpperCase()
  }

  
return 'U'
}

// Fonction pour formater le temps écoulé (localized version inside component)
const createTimeAgo = (t) => (date) => {
  if (!date) return ''
  const now = new Date()
  const past = new Date(date)
  const diff = Math.floor((now - past) / 1000)

  if (diff < 60) return t('time.justNow')
  if (diff < 3600) return t('time.minutesAgo', { count: Math.floor(diff / 60) })
  if (diff < 86400) return t('time.hoursAgo', { count: Math.floor(diff / 3600) })
  
return t('time.daysAgo', { count: Math.floor(diff / 86400) })
}

const NavbarContent = ({ targetLayout } = {}) => {
  const { settings, updateSettings } = useSettings()
  const router = useRouter()
  const { data: session } = useSession()
  const user = session?.user
  const { title, subtitle, icon } = usePageTitle()
  const { hasFeature, loading: licenseLoading, status: licenseStatus, isEnterprise } = useLicense()
  const { roles: rbacRoles, hasPermission } = useRBAC()
  const { currentTenant } = useTenant()
  // Provider-only notifications (ProxCenter update, license / node limit
  // warnings, DRS recommendations) are gated on this flag. Tenant admins
  // see only the alerts and changes scoped to their own connections.
  const isProviderTenant = currentTenant?.id === 'default'

  // Check if AI feature is available AND enabled in settings
  const [aiEnabled, setAiEnabled] = useState(false)
  const aiAvailable = !licenseLoading && hasFeature(Features.AI_INSIGHTS) && aiEnabled

  const canReadAiStatus = hasPermission('connection.view')
  useEffect(() => {
    // The route asks for connection.view: without it the assistant stays off, uncalled.
    if (licenseLoading || !hasFeature(Features.AI_INSIGHTS) || !canReadAiStatus) return
    // Readable by every user who may chat, unlike /settings/ai (admin only).
    fetch('/api/v1/ai/status')
      .then(r => r.ok ? r.json() : null)
      .then(json => { if (json?.data?.enabled) setAiEnabled(true) })
      .catch(() => {})
  }, [licenseLoading, hasFeature, canReadAiStatus])

  // i18n hooks
  const t = useTranslations()
  const { branding } = useBranding()

  // A white label points the icon at its own docs when it has some, and can
  // hide it like the GitHub stars.
  const docsHref = (branding.enabled && branding.docsUrl) || 'https://docs.proxcenter.io'
  const { locale, locales, localeNames, localeFlags, changeLocale, isPending } = useLocale()
  const timeAgo = createTimeAgo(t)

  // Search dialog
  const [searchOpen, setSearchOpen] = useState(false)

  // AI Chat

  // About Dialog

  // What's New
  const { open: whatsNewOpen, hasUnseen: hasNewFeatures, handleOpen: openWhatsNew, handleClose: closeWhatsNew } = useWhatsNew()

  // Menus anchors
  const [langAnchor, setLangAnchor] = useState(null)
  const [notifAnchor, setNotifAnchor] = useState(null)
  const [userAnchor, setUserAnchor] = useState(null)

  // RBAC-based notification visibility. canViewAlerts intentionally uses
  // connection.view rather than alerts.view: vDC tenants don't carry
  // alerts.view in their default role but the alerts API now gates on
  // connection.view and applies tenant + vDC scoping server-side, so they
  // are entitled to see their own scoped alerts in the bell.
  const canViewAlerts = hasPermission('connection.view')
  const canViewAdmin = hasPermission('admin.settings')
  const canViewDrs = hasPermission('automation.view')

  // SWR hooks for notifications — gated by permissions to avoid unnecessary fetches
  const { data: alertsResponse, mutate: mutateAlertRows } = useActiveAlerts(isEnterprise && canViewAlerts)
  // The bell lists the 10 newest active alerts but counts them all, from the
  // summary the alerts page shows, so both always agree (#1086).
  const { data: alertsSummary, mutate: mutateAlertsSummary } = useAlertsSummary(isEnterprise && canViewAlerts)
  const mutateAlerts = () => {
    mutateAlertRows()
    mutateAlertsSummary()
  }
  // DRS placement is a provider concern in MSP/vDC mode (tenants don't pick
  // nodes and we just hid the migrate UI for them). Don't fetch DRS recs
  // for tenants — the messages would expose node names and the tenant has
  // no actionable button anyway.
  const { data: drsRecsResponse, mutate: mutateDrsRecs } = useDRSRecommendations(isEnterprise && canViewDrs && hasFeature(Features.DRS) && isProviderTenant)
  const { data: drsSettingsData } = useDRSSettings(isEnterprise && canViewDrs && isProviderTenant)
  const maxPendingRecs = drsSettingsData?.max_pending_recommendations || 10
  // Version check / GitHub release lookup is provider-only — skip the
  // hourly round-trip for tenants instead of fetching and then hiding.
  const { data: updateInfoData } = useVersionCheck(3600000, isProviderTenant)
  const { data: healthData } = useOrchestratorHealth(isEnterprise)
  // The ProxCenter HA cluster is provider infrastructure (/api/v1/ha/* is
  // provider-only): tenants never get its maintenance notices.
  const { data: haConfigData } = useHaConfig(isEnterprise && isProviderTenant)
  const haDeployed = haConfigData?.deploymentState === 'deployed'
  const { data: haClusterData } = useHaClusterHealth(isEnterprise && haDeployed)

  // Derive notifications from SWR data
  const notifications = useMemo(() => {
    if (!alertsResponse?.data) return []
    const alerts = alertsResponse.data || []
    return alerts.map(a => ({
      id: a.id,
      message: a.message,
      severity: a.severity === 'critical' ? 'crit' : a.severity === 'warning' ? 'warn' : 'info',
      type: a.type,
      source: a.resource_name ? `${a.resource_name} (${a.resource})` : (a.resource || a.connection_id),
      lastSeenAt: a.last_seen_at,
      firstSeenAt: a.first_seen_at,
      occurrences: a.occurrences || 1
    }))
  }, [alertsResponse])

  const notifCount = alertsSummary?.total_active ?? notifications.length
  const notifStats = useMemo(() => {
    if (alertsSummary) return { crit: alertsSummary.critical || 0, warn: alertsSummary.warning || 0 }
    const alerts = alertsResponse?.data || []
    return {
      crit: alerts.filter(a => a.severity === 'critical').length,
      warn: alerts.filter(a => a.severity === 'warning').length
    }
  }, [alertsResponse, alertsSummary])

  const drsRecommendations = useMemo(() => {
    return Array.isArray(drsRecsResponse) ? drsRecsResponse : []
  }, [drsRecsResponse])

  const updateInfo = updateInfoData || null

  // License / version notifications are provider-scoped: they describe the
  // ProxCenter installation as a whole (license seat usage, software
  // version), not anything the tenant owns. canViewAdmin alone isn't
  // enough — a tenant admin still has admin.settings on their own scope
  // but must not see the global health of the platform.

  // License expiration notification (provider only)
  const licenseExpirationNotif = isProviderTenant && canViewAdmin && licenseStatus?.licensed &&
    licenseStatus?.expiration_warn &&
    licenseStatus?.days_remaining > 0 ? {
      id: 'license-expiration',
      message: t('license.expirationWarning', { days: licenseStatus.days_remaining }),
      severity: licenseStatus.days_remaining <= 7 ? 'crit' : 'warn',
      source: 'License',
      isLicenseNotif: true
    } : null

  // Node limit exceeded notification (provider only)
  const nodeLimitNotif = isProviderTenant && canViewAdmin && licenseStatus?.node_status?.exceeded ? {
    id: 'node-limit-exceeded',
    message: t('license.nodeLimitExceeded', {
      current: licenseStatus.node_status.current_nodes,
      max: licenseStatus.node_status.max_nodes
    }),
    severity: 'crit',
    source: 'License',
    isNodeLimitNotif: true
  } : null

  // License bound to another install (provider only): the tab explains,
  // the bell makes sure the amputated UI is never mistaken for Community.
  const bindingNotif = isProviderTenant && canViewAdmin && licenseStatus?.binding_error ? {
    id: 'license-binding-mismatch',
    message: t('license.bindingMismatch'),
    severity: 'crit',
    source: 'License',
    isLicenseNotif: true
  } : null

  // Portal connection (provider only): failing check-ins warn, a lease that
  // ends soon, a moved license or an ended lease are critical, and a
  // blocked (cloned) connection is its own critical item (M6).
  // An air-gapped instance has no portal connection to warn about.
  const conn = licenseStatus?.connection
  const portalReachable = !licenseStatus?.offline && conn?.available
  const connectionNotif = isProviderTenant && canViewAdmin && portalReachable && (conn.status === 'disconnected') && (conn.consecutive_failures || 0) >= 3 ? {
    id: 'license-connection-failing',
    message: t('license.connectionFailing', { count: conn.consecutive_failures }),
    severity: 'warn',
    source: 'License',
    isLicenseNotif: true
  } : null
  const clonedMessage = portalReachable ? connectionClonedNotification(conn) : null
  const connectionClonedNotif = isProviderTenant && canViewAdmin && clonedMessage ? {
    id: 'license-connection-cloned',
    message: t(clonedMessage.key),
    severity: 'crit',
    source: 'License',
    isLicenseNotif: true
  } : null
  const leaseMessage = leaseNotificationMessage(licenseStatus, conn, portalReachable)
  const leaseNotif = isProviderTenant && canViewAdmin && leaseMessage ? {
    id: 'license-lease',
    message: t(leaseMessage.key, leaseMessage.values),
    severity: 'crit',
    source: 'License',
    isLicenseNotif: true
  } : null

  // Update available notification (provider only)
  const updateNotif = isProviderTenant && canViewAdmin && updateInfo?.updateAvailable ? {
    id: 'version-update',
    message: t('about.newVersionAvailable', { version: updateInfo.latestVersion }),
    severity: 'info',
    source: 'ProxCenter',
    isUpdateNotif: true,
    releaseUrl: updateInfo.releaseUrl
  } : null

  // DRS recommendations as notifications (only pending ones, limited per cluster by settings)
  const drsLimitedRecs = useMemo(() => {
    const pending = drsRecommendations.filter(r => r.status === 'pending').sort((a, b) => (b.score || 0) - (a.score || 0))
    const byCluster = new Map()
    for (const rec of pending) {
      const cid = rec.connection_id
      if (!byCluster.has(cid)) byCluster.set(cid, [])
      const arr = byCluster.get(cid)
      if (arr.length < maxPendingRecs) arr.push(rec)
    }
    return Array.from(byCluster.values()).flat()
  }, [drsRecommendations, maxPendingRecs])

  const drsNotifications = drsLimitedRecs
    .map(r => ({
      id: `drs-${r.id}`,
      message: t('drs.recommendationNotif', {
        vm: r.vm_name,
        source: r.source_node,
        target: r.target_node
      }),
      severity: r.priority === 'critical' ? 'crit' : r.priority === 'high' ? 'warn' : 'info',
      source: 'DRS',
      isDrsNotif: true,
      recommendation: r
    }))

  // Background compliance reports, ready or failed, until removed or expired:
  // the bell is where a report the user asked for is waiting for them.
  const { tasks: pcTasks, updateTask: updatePcTask } = useProxCenterTasks()
  const reportNotifs = useMemo(
    () => reportBellItems(pcTasks).map(item => ({
      id: `bell-${item.taskId}`,
      severity: item.status === 'done' ? 'info' : 'warn',
      isReportNotif: true,
      report: item
    })),
    [pcTasks]
  )
  const dismissReport = item => updatePcTask(item.taskId, { dismissed: true })
  const downloadReport = item => {
    setNotifAnchor(null)
    triggerUrlDownload(item.downloadUrl)
    dismissReport(item)
  }

  // Combined notifications (reports + update + node limit + license + DRS + alerts)
  const allNotifications = [
    ...reportNotifs,
    ...(nodeLimitNotif ? [nodeLimitNotif] : []),
    ...(updateNotif ? [updateNotif] : []),
    ...(licenseExpirationNotif ? [licenseExpirationNotif] : []),
    ...(bindingNotif ? [bindingNotif] : []),
    ...(connectionNotif ? [connectionNotif] : []),
    ...(connectionClonedNotif ? [connectionClonedNotif] : []),
    ...(leaseNotif ? [leaseNotif] : []),
    ...drsNotifications,
    ...notifications
  ]

  // Combined count
  const drsCount = drsNotifications.length
  const totalNotifCount = notifCount + reportNotifs.length + (licenseExpirationNotif ? 1 : 0) + (updateNotif ? 1 : 0) + (nodeLimitNotif ? 1 : 0) + (bindingNotif ? 1 : 0) + (connectionNotif ? 1 : 0) + (connectionClonedNotif ? 1 : 0) + (leaseNotif ? 1 : 0) + drsCount

  // Combined stats
  const totalNotifStats = {
    crit: notifStats.crit + (licenseExpirationNotif?.severity === 'crit' ? 1 : 0) + (nodeLimitNotif ? 1 : 0) + (bindingNotif ? 1 : 0) + (connectionClonedNotif ? 1 : 0) + (leaseNotif ? 1 : 0) + drsNotifications.filter(d => d.severity === 'crit').length,
    warn: notifStats.warn + (licenseExpirationNotif?.severity === 'warn' ? 1 : 0) + (connectionNotif ? 1 : 0) + drsNotifications.filter(d => d.severity === 'warn').length + reportNotifs.filter(r => r.severity === 'warn').length,
    info: (updateNotif ? 1 : 0) + drsNotifications.filter(d => d.severity === 'info').length + reportNotifs.filter(r => r.severity === 'info').length,
    drs: drsCount
  }

  const openLang = Boolean(langAnchor)
  const openNotif = Boolean(notifAnchor)
  const openUser = Boolean(userAnchor)

  // Acquitter une alerte depuis la cloche (via orchestrator)
  const handleAcknowledge = async (e, alertId) => {
    e.stopPropagation()

    try {
      const res = await fetch(`/api/v1/orchestrator/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          acknowledged_by: user?.email || user?.name || 'unknown'
        })
      })

      if (res.ok) {
        mutateAlerts()
      }
    } catch (e) {
      console.error('Failed to acknowledge:', e)
    }
  }

  // Résoudre une alerte (via orchestrator)
  const handleDeleteOne = async (e, alertId) => {
    e.stopPropagation()

    try {
      const res = await fetch(`/api/v1/orchestrator/alerts/${alertId}/resolve`, {
        method: 'POST'
      })

      if (res.ok) {
        mutateAlerts()
      }
    } catch (e) {
      console.error('Failed to resolve:', e)
    }
  }

  // Résoudre toutes les alertes affichées (via orchestrator)
  const handleDeleteAll = async () => {
    if (notifications.length === 0) return
    if (!confirm(t('alerts.resolveConfirm', { count: notifications.length }))) return

    try {
      const res = await fetch('/api/v1/orchestrator/alerts', {
        method: 'DELETE'
      })

      if (res.ok) {
        mutateAlerts()
      }
    } catch (e) {
      console.error('Failed to clear all:', e)
    }
  }

  // Acquitter toutes les alertes (via orchestrator - une par une)
  const handleAcknowledgeAll = async () => {
    if (notifications.length === 0) return
    
    try {
      const userId = user?.email || user?.name || 'unknown'

      for (const notif of notifications) {
        await fetch(`/api/v1/orchestrator/alerts/${notif.id}/acknowledge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ acknowledged_by: userId })
        })
      }

      mutateAlerts()
    } catch (e) {
      console.error('Failed to acknowledge all:', e)
    }
  }

  // Charger les notifications quand on ouvre le menu
  const handleOpenNotif = (e) => {
    setNotifAnchor(e.currentTarget)
    mutateAlerts()
  }

  // Ctrl/Cmd + K => open search; ESC => close
  useEffect(() => {
    const onKeyDown = e => {
      const isK = e.key?.toLowerCase() === 'k'

      if ((e.ctrlKey || e.metaKey) && isK) {
        e.preventDefault()
        setSearchOpen(true)
      }

      if (e.key === 'Escape') {
        setSearchOpen(false)
        setLangAnchor(null)
        setNotifAnchor(null)
        setUserAnchor(null)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    
return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const handleLogout = async () => {
    setUserAnchor(null)
    await federatedSignOut('/login')
  }

  // PXCore (orchestrator) status - derived from orchestrator-native components only
  const pxcoreStatus = useMemo(() => {
    if (!healthData) return { status: 'unknown', components: null }

    const components = healthData.components

    // Derive status from orchestrator-internal health (database, DRS engine)
    // NOT from infrastructure metrics (connections, alerts)
    let status = 'healthy'

    if (components?.database && components.database.status !== 'ok' && components.database.status !== 'connected') {
      status = 'error'
    }

    return { status, components }
  }, [healthData])

  // PXCore status colors and labels
  const getPXCoreInfo = (status, components) => {
    let details = ''

    if (components) {
      const parts = []

      // Database status (orchestrator-native)
      if (components.database) {
        const dbOk = components.database.status === 'ok' || components.database.status === 'connected'
        parts.push(dbOk ? t('pxcore.databaseOk') : t('pxcore.databaseError'))
      }

      // Only show DRS info if license feature is available
      if (components.drs && hasFeature(Features.DRS)) {
        parts.push(components.drs.enabled ? t('pxcore.drsActive') : t('pxcore.drsInactive'))

        if (components.drs.active_migrations > 0) {
          parts.push(t('pxcore.migrations', { count: components.drs.active_migrations }))
        }
      }

      details = parts.length > 0 ? ` • ${parts.join(' • ')}` : ''
    }

    switch (status) {
      case 'healthy':
        return { color: '#4caf50', label: `${t('pxcore.operational')}${details}`, icon: 'ri-pulse-line' }
      case 'degraded':
        return { color: '#ff9800', label: `${t('pxcore.degraded')}${details}`, icon: 'ri-pulse-line' }
      case 'error':
        return { color: '#f44336', label: `${t('pxcore.error')}${details}`, icon: 'ri-pulse-line' }
      case 'offline':
        return { color: '#9e9e9e', label: t('pxcore.offline'), icon: 'ri-pulse-line' }
      default:
        return { color: '#9e9e9e', label: t('pxcore.unknown'), icon: 'ri-pulse-line' }
    }
  }

  const pxcoreInfo = getPXCoreInfo(pxcoreStatus.status, pxcoreStatus.components)

  const haStatus = useMemo(() => {
    if (!haDeployed || !haClusterData) return null
    const members = haClusterData.patroni?.members || []
    const maintenanceNodes = (haConfigData?.nodes || []).filter(n => n.maintenance).map(n => n.name)
    const available = members.filter(m => m.state === 'running' && !maintenanceNodes.includes(m.name)).length
    const total = members.length || 3
    if (available >= total) return { color: '#4caf50', label: t('ha.healthy', { running: available, total }), level: 'healthy' }
    if (available >= 2) return { color: '#ff9800', label: t('ha.degraded', { running: available, total }), level: 'degraded' }
    return { color: '#f44336', label: t('ha.critical', { running: available, total }), level: 'critical' }
  }, [haDeployed, haClusterData, haConfigData, t])

  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', width: '100%', gap: 2, px: 2, position: 'relative' }}>
        {/* Page Title - Left side, stopped short of the centered search bar (360 px) so a long subtitle ends in an ellipsis instead of running under it */}
        <Box sx={{ flex: 1, display: { xs: 'none', md: 'flex' }, alignItems: 'center', gap: 2, minWidth: 0, maxWidth: 'calc(50% - 196px)' }}>
          {title && (
            <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }}>
              {icon && (
                <i
                  className={icon}
                  style={{
                    fontSize: 18,
                    color: 'var(--mui-palette-primary-main)',
                    opacity: 0.9,
                    flexShrink: 0,
                    position: 'relative',
                    top: 2
                  }}
                />
              )}
              <Typography
                variant='h6'
                className='pc-page-title'
                sx={{
                  fontWeight: 800,
                  lineHeight: 1,
                  whiteSpace: 'nowrap',
                  fontSize: '1.1rem'
                }}
              >
                {title}
              </Typography>
              {subtitle && (
                <>
                  <Typography
                    component='span'
                    sx={{
                      opacity: 0.3,
                      mx: 0.5,
                      fontSize: '0.9rem',
                      lineHeight: 1
                    }}
                  >
                    •
                  </Typography>
                  <Typography
                    variant='body2'
                    sx={{
                      opacity: 0.5,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: '0.85rem',
                      lineHeight: 1
                    }}
                  >
                    {subtitle}
                  </Typography>
                </>
              )}
            </Box>
          )}
        </Box>

        {/* Search bar - Centered absolutely */}
        <Box sx={{ position: 'absolute', left: '50%', transform: 'translateX(-50%)', zIndex: 1 }}>
          <Box
            onClick={() => setSearchOpen(true)}
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 1,
              px: 1.5,
              py: 0.5,
              borderRadius: 2,
              border: '1px solid',
              borderColor: 'divider',
              cursor: 'pointer',
              width: 360,
              transition: 'all 0.2s',
              '&:hover': {
                borderColor: 'primary.main',
                bgcolor: 'action.hover'
              }
            }}
          >
            <i className='ri-search-line' style={{ opacity: 0.5, fontSize: '1rem' }} />
            <Typography variant='body2' sx={{ opacity: 0.5, flex: 1, fontSize: '0.8rem', userSelect: 'none' }}>
              {t('navbar.search')}...
            </Typography>
          </Box>
        </Box>

        {/* RIGHT ICONS */}
        <Box sx={{ flex: 1, display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 1 }}>
          {/* GitHub Stars */}
          {(!branding.enabled || branding.showGithubStars !== false) && (
          <Tooltip title='Star us on GitHub'>
            <Box
              component='a'
              href='https://github.com/adminsyspro/proxcenter-ui'
              target='_blank'
              rel='noopener noreferrer'
              sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.5,
                textDecoration: 'none',
                color: 'text.secondary',
                px: 1,
                py: 0.25,
                borderRadius: 1,
                border: '1px solid',
                borderColor: 'divider',
                fontSize: '0.75rem',
                fontWeight: 600,
                transition: 'all 0.2s',
                '&:hover': {
                  borderColor: 'primary.main',
                  color: 'primary.main',
                  bgcolor: 'action.hover',
                }
              }}
            >
              <i className='ri-github-fill' style={{ fontSize: 16 }} />
              <GitHubStars />
            </Box>
          </Tooltip>
          )}


          {/* Docs */}
          {(!branding.enabled || branding.showDocs !== false) && (
            <Tooltip title={t('navbar.documentation')}>
              <IconButton
                component='a' href={docsHref} target='_blank' rel='noopener noreferrer'
                aria-label={t('navbar.documentation')} size='small'
              >
                <i className='ri-book-open-line' />
              </IconButton>
            </Tooltip>
          )}

          {/* Lang */}
          <Tooltip title={t('navbar.language')}>
            <span>
              <IconButton aria-label={t('navbar.language')} size='small' onClick={e => setLangAnchor(e.currentTarget)} disabled={isPending}>
                <i className='ri-translate-2' />
              </IconButton>
            </span>
          </Tooltip>

          {/* HA Cluster Status */}
          {haStatus && (
            <Tooltip title={haStatus.label}>
              <IconButton
                size='small'
                onClick={() => router.push('/settings')}
              >
                <i className='ri-shield-check-line' style={{ color: haStatus.color, fontSize: 20 }} />
              </IconButton>
            </Tooltip>
          )}

          {/* Theme Dropdown */}
          <ThemeDropdown />

          {/* Running Tasks */}
          <TasksDropdown />

          {/* Notifications */}
          <Tooltip title={t('navbar.notifications')}>
            <IconButton size='small' onClick={handleOpenNotif}>
              <Badge
                badgeContent={totalNotifCount}
                color={totalNotifStats.crit > 0 ? 'error' : 'warning'}
                invisible={totalNotifCount === 0}
              >
                <i className='ri-notification-3-line' />
              </Badge>
            </IconButton>
          </Tooltip>

          {/* Toggle Layout */}
          <Tooltip title={t(targetLayout === 'vertical' ? 'navbar.verticalLayout' : 'navbar.horizontalLayout')}>
            <IconButton size='small' onClick={() => updateSettings({ layout: targetLayout || 'horizontal' })}>
              <i className={targetLayout === 'vertical' ? 'ri-layout-left-line' : 'ri-layout-top-line'} />
            </IconButton>
          </Tooltip>

          {/* vDC context switcher */}
          <VdcSwitcher />

          {/* Tenant Switcher */}
          <TenantSwitcher />

          {/* Profile */}
          <Tooltip title={t('navbar.profile')}>
            <IconButton size='small' onClick={e => setUserAnchor(e.currentTarget)}>
              <Avatar
                src={user?.avatar || undefined}
                sx={{
                  width: 32,
                  height: 32,
                  fontSize: '0.75rem',
                  fontWeight: 600,
                  bgcolor: 'primary.main',
                  color: 'primary.contrastText'
                }}
              >
                {!user?.avatar && getInitials(user?.name, user?.email)}
              </Avatar>
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      {/* COMMAND PALETTE (Ctrl+K) */}
      <CommandPalette open={searchOpen} onClose={() => setSearchOpen(false)} />

      {/* LANGUAGE MENU */}
      <Menu anchorEl={langAnchor} open={openLang} onClose={() => setLangAnchor(null)}>
        {locales.map((loc) => (
          <MenuItem
            key={loc}
            onClick={() => {
              changeLocale(loc)
              setLangAnchor(null)
            }}
            selected={locale === loc}
          >
            <ListItemIcon sx={{ minWidth: 'auto', mr: 2 }}>
              <CountryFlag code={localeCountryCodes[loc]} size={22} />
            </ListItemIcon>
            {t(`languages.${loc}`)}
          </MenuItem>
        ))}
      </Menu>

      {/* NOTIFICATIONS MENU */}
      <Menu
        anchorEl={notifAnchor}
        open={openNotif}
        onClose={() => setNotifAnchor(null)}
        slotProps={{ paper: {
          sx: { width: 400, maxHeight: 520 }
        } }}
      >
        <Box sx={{ px: 2, py: 1.5, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>{t('navbar.notifications')}</Typography>
          <Box sx={{ display: 'flex', gap: 0.5 }}>
            {totalNotifStats.crit > 0 && (
              <Chip
                size='small'
                label={`${totalNotifStats.crit} ${totalNotifStats.crit > 1 ? t('alerts.criticals') : t('alerts.critical')}`}
                color='error'
                sx={{ height: 20, fontSize: '0.6rem' }}
              />
            )}
            {totalNotifStats.warn > 0 && (
              <Chip
                size='small'
                label={`${totalNotifStats.warn} ${totalNotifStats.warn > 1 ? t('alerts.warnings') : t('alerts.warning')}`}
                color='warning'
                sx={{ height: 20, fontSize: '0.6rem' }}
              />
            )}
            {totalNotifStats.drs > 0 && (
              <Chip
                size='small'
                label={`${totalNotifStats.drs} DRS`}
                color='primary'
                sx={{ height: 20, fontSize: '0.6rem' }}
              />
            )}
          </Box>
        </Box>
        <Divider />

        {allNotifications.length === 0 ? (
          <Box sx={{ py: 3, textAlign: 'center' }}>
            <i className='ri-checkbox-circle-line' style={{ fontSize: 32, color: 'var(--mui-palette-success-main)', opacity: 0.7 }} />
            <Typography variant='body2' sx={{ mt: 1, opacity: 0.7 }}>
              {t('alerts.noActiveAlerts')}
            </Typography>
            <Typography variant='caption' sx={{ opacity: 0.5 }}>
              {t('alerts.allSystemsNormal')}
            </Typography>
          </Box>
        ) : (
          <Box sx={{ maxHeight: 360, overflow: 'auto' }}>
            {allNotifications.map((notif) => {
              if (notif.isReportNotif) {
                return <ReportBellRow key={notif.id} item={notif.report} onDownload={downloadReport} onDismiss={dismissReport} />
              }

              // Handle update notification specially
              if (notif.isUpdateNotif) {
                return (
                  <Box
                    key={notif.id}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      py: 1.5,
                      px: 2,
                      borderLeft: '3px solid',
                      borderColor: 'info.main',
                      cursor: 'pointer',
                      bgcolor: 'info.lighter',
                      '&:hover': { bgcolor: 'info.light', opacity: 0.9 }
                    }}
                    onClick={() => {
                      setNotifAnchor(null)
                      openWhatsNew()
                    }}
                  >
                    <ListItemIcon sx={{ minWidth: 36 }}>
                      <i className='ri-download-cloud-line' style={{
                        color: 'var(--mui-palette-info-main)',
                        fontSize: 20
                      }} />
                    </ListItemIcon>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant='body2' sx={{
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontSize: '0.8rem'
                      }}>
                        {notif.message}
                      </Typography>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                        <Chip
                          size='small'
                          label={t('about.updateAvailable')}
                          color='info'
                          sx={{ height: 16, fontSize: '0.55rem', fontWeight: 700 }}
                        />
                        {updateInfo?.latestVersion && (
                          <Typography variant='caption' sx={{ opacity: 0.6, fontSize: '0.65rem', fontFamily: 'JetBrains Mono, monospace' }}>
                            v{updateInfo.latestVersion}
                          </Typography>
                        )}
                      </Box>
                    </Box>
                    <Box sx={{ display: 'flex', ml: 1 }}>
                      {notif.releaseUrl && (
                        <Tooltip title={t('about.viewRelease')}>
                          <IconButton
                            size='small'
                            onClick={(e) => {
                              e.stopPropagation()
                              window.open(notif.releaseUrl, '_blank')
                            }}
                            sx={{
                              opacity: 0.7,
                              '&:hover': { opacity: 1, color: 'info.main' }
                            }}
                          >
                            <i className='ri-external-link-line' style={{ fontSize: 16 }} />
                          </IconButton>
                        </Tooltip>
                      )}
                    </Box>
                  </Box>
                )
              }

              // Handle license notification specially
              if (notif.isLicenseNotif) {
                const licenseColor = notif.severity === 'crit' ? 'error' : 'warning'
                return (
                  <Box
                    key={notif.id}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      py: 1.5,
                      px: 2,
                      borderLeft: '3px solid',
                      borderColor: `${licenseColor}.main`,
                      cursor: 'pointer',
                      bgcolor: `${licenseColor}.lighter`,
                      '&:hover': { bgcolor: `${licenseColor}.light`, opacity: 0.9 }
                    }}
                    onClick={() => {
                      setNotifAnchor(null)
                      router.push('/settings')
                    }}
                  >
                    <ListItemIcon sx={{ minWidth: 36 }}>
                      <i className='ri-key-2-line' style={{
                        color: `var(--mui-palette-${licenseColor}-main)`,
                        fontSize: 20
                      }} />
                    </ListItemIcon>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant='body2' sx={{
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontSize: '0.8rem'
                      }}>
                        {notif.message}
                      </Typography>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                        <Chip
                          size='small'
                          label={notif.severity === 'crit' ? t('license.expiringSoon') : t('license.expiringNotice')}
                          color={licenseColor}
                          sx={{ height: 16, fontSize: '0.55rem', fontWeight: 700 }}
                        />
                        <Typography variant='caption' sx={{ opacity: 0.6, fontSize: '0.65rem' }}>
                          {notif.source}
                        </Typography>
                      </Box>
                    </Box>
                    <Box sx={{ display: 'flex', ml: 1 }}>
                      <Tooltip title={t('license.renewLicense')}>
                        <IconButton
                          size='small'
                          onClick={(e) => {
                            e.stopPropagation()
                            setNotifAnchor(null)
                            router.push('/settings')
                          }}
                          sx={{
                            opacity: 0.7,
                            '&:hover': { opacity: 1, color: `${licenseColor}.main` }
                          }}
                        >
                          <i className='ri-arrow-right-line' style={{ fontSize: 16 }} />
                        </IconButton>
                      </Tooltip>
                    </Box>
                  </Box>
                )
              }

              // Handle node limit exceeded notification
              if (notif.isNodeLimitNotif) {
                return (
                  <Box
                    key={notif.id}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      py: 1.5,
                      px: 2,
                      borderLeft: '3px solid',
                      borderColor: 'error.main',
                      cursor: 'pointer',
                      bgcolor: 'error.lighter',
                      '&:hover': { bgcolor: 'error.light', opacity: 0.9 }
                    }}
                    onClick={() => {
                      setNotifAnchor(null)
                      router.push('/settings')
                    }}
                  >
                    <ListItemIcon sx={{ minWidth: 36 }}>
                      <i className='ri-server-line' style={{
                        color: 'var(--mui-palette-error-main)',
                        fontSize: 20
                      }} />
                    </ListItemIcon>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant='body2' sx={{
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontSize: '0.8rem'
                      }}>
                        {notif.message}
                      </Typography>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                        <Chip
                          size='small'
                          label={t('license.nodeLimitWarning')}
                          color='error'
                          sx={{ height: 16, fontSize: '0.55rem', fontWeight: 700 }}
                        />
                      </Box>
                    </Box>
                    <Box sx={{ display: 'flex', ml: 1 }}>
                      <Tooltip title={t('license.nodeLimitUpgrade')}>
                        <IconButton
                          size='small'
                          onClick={(e) => {
                            e.stopPropagation()
                            window.open('https://proxcenter.io/account/subscribe', '_blank')
                          }}
                          sx={{
                            opacity: 0.7,
                            '&:hover': { opacity: 1, color: 'error.main' }
                          }}
                        >
                          <i className='ri-shopping-cart-line' style={{ fontSize: 16 }} />
                        </IconButton>
                      </Tooltip>
                    </Box>
                  </Box>
                )
              }

              // Handle DRS recommendation notification
              if (notif.isDrsNotif) {
                const drsColor = notif.severity === 'crit' ? 'error' : notif.severity === 'warn' ? 'warning' : 'info'
                const rec = notif.recommendation
                return (
                  <Box
                    key={notif.id}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      py: 1.5,
                      px: 2,
                      borderLeft: '3px solid',
                      borderColor: 'primary.main',
                      cursor: 'pointer',
                      '&:hover': { bgcolor: 'action.hover' }
                    }}
                    onClick={() => {
                      setNotifAnchor(null)
                      router.push('/automation/drs')
                    }}
                  >
                    <ListItemIcon sx={{ minWidth: 36 }}>
                      <i className='ri-swap-line' style={{
                        color: 'var(--mui-palette-primary-main)',
                        fontSize: 20
                      }} />
                    </ListItemIcon>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant='body2' sx={{
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontSize: '0.8rem'
                      }}>
                        {rec.vm_name}
                      </Typography>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                        <Chip
                          size='small'
                          label='DRS'
                          color='primary'
                          sx={{ height: 16, fontSize: '0.55rem', fontWeight: 700 }}
                        />
                        <Typography variant='caption' sx={{ opacity: 0.6, fontSize: '0.65rem' }}>
                          {rec.source_node} → {rec.target_node}
                        </Typography>
                      </Box>
                      <Typography variant='caption' sx={{ opacity: 0.5, fontSize: '0.6rem', display: 'block', mt: 0.25 }}>
                        {drsReasonText(rec, t)}
                      </Typography>
                    </Box>
                    <Box sx={{ display: 'flex', ml: 1 }}>
                      <Tooltip title={t('drs.viewRecommendations')}>
                        <IconButton
                          size='small'
                          onClick={(e) => {
                            e.stopPropagation()
                            setNotifAnchor(null)
                            router.push('/automation/drs')
                          }}
                          sx={{
                            opacity: 0.7,
                            '&:hover': { opacity: 1, color: 'primary.main' }
                          }}
                        >
                          <i className='ri-arrow-right-line' style={{ fontSize: 16 }} />
                        </IconButton>
                      </Tooltip>
                    </Box>
                  </Box>
                )
              }

              const { icon, color } = getAlertIcon(notif)

              return (
                <Box
                  key={notif.id}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    py: 1.5,
                    px: 2,
                    borderLeft: '3px solid',
                    borderColor: `${color}.main`,
                    cursor: 'pointer',
                    '&:hover': { bgcolor: 'action.hover' }
                  }}
                  onClick={() => {
                    setNotifAnchor(null)
                    router.push('/operations/alerts')
                  }}
                >
                  <ListItemIcon sx={{ minWidth: 36 }}>
                    <i className={icon} style={{
                      color: `var(--mui-palette-${color}-main)`,
                      fontSize: 20
                    }} />
                  </ListItemIcon>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant='body2' sx={{
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: '0.8rem'
                    }}>
                      {notif.message}
                    </Typography>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                      <Chip
                        size='small'
                        label={t(severityLabelKey(notif.severity)).toUpperCase()}
                        color={color}
                        sx={{ height: 16, fontSize: '0.55rem', fontWeight: 700 }}
                      />
                      <Typography variant='caption' sx={{ opacity: 0.6, fontSize: '0.65rem' }}>
                        {notif.source}
                      </Typography>
                      <Typography variant='caption' sx={{ opacity: 0.5, fontSize: '0.65rem' }}>
                        • {timeAgo(notif.lastSeenAt || notif.firstSeenAt)}
                      </Typography>
                      {notif.occurrences > 1 && (
                        <Chip
                          size='small'
                          label={`×${notif.occurrences}`}
                          variant='outlined'
                          sx={{ height: 14, fontSize: '0.55rem', ml: 0.5 }}
                        />
                      )}
                    </Box>
                  </Box>
                  <Box sx={{ display: 'flex', ml: 1 }}>
                    <Tooltip title={t('alerts.acknowledge')}>
                      <IconButton
                        size='small'
                        onClick={(e) => handleAcknowledge(e, notif.id)}
                        sx={{
                          opacity: 0.5,
                          '&:hover': { opacity: 1, color: 'warning.main' }
                        }}
                      >
                        <i className='ri-checkbox-circle-line' style={{ fontSize: 16 }} />
                      </IconButton>
                    </Tooltip>
                    <Tooltip title={t('common.delete')}>
                      <IconButton
                        size='small'
                        onClick={(e) => handleDeleteOne(e, notif.id)}
                        sx={{
                          opacity: 0.5,
                          '&:hover': { opacity: 1, color: 'error.main' }
                        }}
                      >
                        <i className='ri-delete-bin-line' style={{ fontSize: 16 }} />
                      </IconButton>
                    </Tooltip>
                  </Box>
                </Box>
              )
            })}
          </Box>
        )}
        
        <Divider />
        
        {/* Actions globales */}
        {notifications.length > 0 && (
          <Box sx={{ px: 2, py: 1, display: 'flex', gap: 1, justifyContent: 'center' }}>
            <Tooltip title={t('alerts.acknowledgeAll')}>
              <IconButton
                size='small'
                onClick={handleAcknowledgeAll}
                sx={{ color: 'warning.main' }}
              >
                <i className='ri-checkbox-multiple-line' style={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
            <Tooltip title={t('alerts.resolveAll')}>
              <IconButton
                size='small'
                onClick={handleDeleteAll}
                sx={{ color: 'error.main' }}
              >
                <i className='ri-delete-bin-2-line' style={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
          </Box>
        )}

        <Divider />
        <MenuItem
          onClick={() => {
            setNotifAnchor(null)
            router.push('/operations/alerts')
          }}
          sx={{ justifyContent: 'center', py: 1.5 }}
        >
          <Typography variant='body2' color='primary' sx={{ fontWeight: 600 }}>
            {t('alerts.viewAll')}
          </Typography>
        </MenuItem>
      </Menu>

      {/* USER MENU */}
      <Menu anchorEl={userAnchor} open={openUser} onClose={() => setUserAnchor(null)}>
        {/* User info header */}
        <Box sx={{ px: 2, py: 1.5 }}>
          <Typography variant='subtitle2' sx={{ fontWeight: 600 }}>
            {user?.name || t('user.defaultName')}
          </Typography>
          <Typography variant='caption' sx={{ opacity: 0.6 }}>
            {user?.email}
          </Typography>
          {rbacRoles.length > 0 && (
            <Chip
              size='small'
              label={rbacRoles[0]?.name || '—'}
              sx={{ ml: 1, height: 20, fontSize: '0.65rem', bgcolor: rbacRoles[0]?.color || undefined, color: '#fff' }}
            />
          )}
        </Box>

        {isEnterprise && <Divider />}
        {isEnterprise && (
          <Box sx={{ px: 2, py: 1 }}>
            <Typography variant='caption' sx={{ opacity: 0.6, fontWeight: 600, textTransform: 'uppercase', fontSize: '0.65rem' }}>
              Backend Status
            </Typography>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 0.5 }}>
              <Box
                sx={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  bgcolor: pxcoreInfo.color,
                  boxShadow: `0 0 6px ${pxcoreInfo.color}`,
                  flexShrink: 0,
                  animation: pxcoreStatus.syncing
                    ? 'pxcore-sync 0.8s ease-in-out infinite'
                    : pxcoreStatus.status === 'healthy'
                      ? 'pxcore-glow 2s ease-in-out infinite'
                      : 'none',
                  '@keyframes pxcore-glow': {
                    '0%, 100%': { opacity: 1, boxShadow: `0 0 6px ${pxcoreInfo.color}` },
                    '50%': { opacity: 0.6, boxShadow: `0 0 2px ${pxcoreInfo.color}` }
                  },
                  '@keyframes pxcore-sync': {
                    '0%, 100%': { transform: 'scale(1)', opacity: 1 },
                    '50%': { transform: 'scale(1.3)', opacity: 0.5 }
                  },
                }}
              />
              <Typography variant='body2' sx={{ fontSize: '0.8rem' }}>
                {pxcoreStatus.status === 'healthy' ? t('pxcore.operational') :
                 pxcoreStatus.status === 'degraded' ? t('pxcore.degraded') :
                 pxcoreStatus.status === 'error' ? t('pxcore.error') :
                 pxcoreStatus.status === 'offline' ? t('pxcore.offline') :
                 t('pxcore.unknown')}
              </Typography>
            </Box>
          </Box>
        )}

        <Divider />

        <MenuItem
          onClick={() => {
            setUserAnchor(null)
            router.push('/profile')
          }}
        >
          <ListItemIcon>
            <i className='ri-user-line' />
          </ListItemIcon>
          {t('navbar.profile')}
        </MenuItem>

        <MenuItem
          onClick={() => {
            setUserAnchor(null)
            router.push('/settings')
          }}
        >
          <ListItemIcon>
            <i className='ri-settings-3-line' />
          </ListItemIcon>
          {t('navigation.settings')}
        </MenuItem>

        {hasPermission('admin.users') && (
          <MenuItem
            onClick={() => {
              setUserAnchor(null)
              router.push('/security/users')
            }}
          >
            <ListItemIcon>
              <i className='ri-shield-user-line' />
            </ListItemIcon>
            {t('navigation.users')}
          </MenuItem>
        )}

        <Divider />

        {(!branding.enabled || branding.showWhatsNew !== false) && (
        <MenuItem
          onClick={() => {
            setUserAnchor(null)
            openWhatsNew()
          }}
        >
          <ListItemIcon>
            <i className='ri-megaphone-line' />
          </ListItemIcon>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            {t('whatsNew.title', { defaultMessage: "What's New" })}
            {hasNewFeatures && (
              <Box sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: 'primary.main', flexShrink: 0 }} />
            )}
          </Box>
        </MenuItem>
        )}


        <Divider />

        <MenuItem onClick={handleLogout} sx={{ color: 'error.main' }}>
          <ListItemIcon>
            <i className='ri-logout-box-r-line' style={{ color: 'inherit' }} />
          </ListItemIcon>
          {t('auth.logout')}
        </MenuItem>
      </Menu>

      {/* AI Chat Drawer */}
      <AIChatWidget available={aiAvailable} />

      {/* What's New Dialog */}
      <WhatsNewDialog
        open={whatsNewOpen}
        onClose={closeWhatsNew}
        updateInfo={isProviderTenant && canViewAdmin ? updateInfo : null}
        canUpgrade={isProviderTenant && canViewAdmin}
      />
    </>
  )
}

export default NavbarContent
