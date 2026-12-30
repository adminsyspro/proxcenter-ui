'use client'

import { useState, useEffect, useRef, useCallback } from 'react'
import { useTranslations } from 'next-intl'

import Link from 'next/link'

import {
  Badge,
  Box,
  CircularProgress,
  IconButton,
  Menu,
  Tooltip,
  Typography,
  Divider,
  Chip,
  Button,
  Switch,
} from '@mui/material'

import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { useRunningTasks } from '@/hooks/useRunningTasks'
import { useRecentChanges } from '@/hooks/useChanges'
import { useRollingUpdates } from '@/contexts/RollingUpdateContext'
import { useBranding } from '@/contexts/BrandingContext'
import { buildTabAlertTitle, buildTabTitle, undecorateTabTitle } from '@/lib/tasks/tabTitle'
import { INFRA_TYPES } from '@/lib/changes/infra'
import { useTenant } from '@/contexts/TenantContext'
import { useActiveDeployments } from '@/hooks/useNavbarNotifications'
import { useSharedTasks } from '@/hooks/useSharedTasks'
import { openMigration } from '@/lib/migration/migrationJobOpen'
import { useProxCenterTasks } from '@/contexts/ProxCenterTasksContext'
import { activeMigrations, isWaitingForCutover, migrationStepText } from '@/lib/tasks/activeMigrations'
import { useRouter } from 'next/navigation'

type RunningTask = {
  id: string
  startTime: string
  type: string
  typeLabel: string
  icon: string
  entity: string | null
  node: string
  user: string
  durationSec: number
  connectionId: string
  connectionName: string
}

type RecentChange = {
  id: number
  timestamp: string
  resourceType: string
  resourceId: string
  resourceName: string
  action: string
  node: string
  connectionName: string
  fields: { field: string; oldValue: string; newValue: string }[] | null
}

const changeActionIcons: Record<string, string> = {
  config_changed: 'ri-settings-3-line',
  created: 'ri-add-circle-line',
  deleted: 'ri-delete-bin-line',
  migrated: 'ri-swap-box-line',
  backup: 'ri-archive-line',
}

const resourceTypeIcons: Record<string, string> = {
  vm: 'ri-computer-line',
  ct: 'ri-instance-line',
  node: 'ri-server-line',
  storage: 'ri-database-2-line',
  firewall: 'ri-shield-line',
  access: 'ri-key-2-line',
  network: 'ri-router-line',
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  const hours = Math.floor(seconds / 3600)
  const mins = Math.floor((seconds % 3600) / 60)


return `${hours}h ${mins}m`
}

// Vérifier si les notifications sont supportées
const isNotificationSupported = () => {
  return typeof window !== 'undefined' && 'Notification' in window
}

// Demander la permission
const requestNotificationPermission = async (): Promise<boolean> => {
  if (!isNotificationSupported()) return false

  if (Notification.permission === 'granted') return true
  if (Notification.permission === 'denied') return false

  const permission = await Notification.requestPermission()


return permission === 'granted'
}

// Envoyer une notification système
const sendNotification = (title: string, options?: NotificationOptions) => {
  if (!isNotificationSupported() || Notification.permission !== 'granted') return

  try {
    const notification = new Notification(title, {
      icon: '/favicon.ico',
      badge: '/favicon.ico',
      ...options
    })

    setTimeout(() => notification.close(), 5000)

    notification.onclick = () => {
      window.focus()
      notification.close()
    }
  } catch (e) {
    console.error('Notification error:', e)
  }
}

// Faire clignoter le titre
let blinkInterval: NodeJS.Timeout | null = null

const startTitleBlink = (message: string, baseTitle: string) => {
  if (typeof document === 'undefined') return

  // Arrêter le clignotement précédent
  if (blinkInterval) {
    clearInterval(blinkInterval)
  }

  let isOriginal = false
  const originalTitleNow = document.title

  // Same shape as buildTabTitle, marker then separator then base, so that a
  // remount during the 10 s blink can strip it back to the base title.
  const alert = buildTabAlertTitle(message, baseTitle)

  blinkInterval = setInterval(() => {
    document.title = isOriginal ? originalTitleNow : alert
    isOriginal = !isOriginal
  }, 1000)

  // Arrêter après 10 secondes
  setTimeout(() => {
    if (blinkInterval) {
      clearInterval(blinkInterval)
      blinkInterval = null
    }
  }, 10000)
}

const stopTitleBlink = () => {
  if (blinkInterval) {
    clearInterval(blinkInterval)
    blinkInterval = null
  }
}

/** Rows of the Migrations section before "N more". */
const MIGRATIONS_SHOWN = 5

export default function TasksDropdown() {
  const t = useTranslations()
  // A vDC tenant neither chooses nor reads its hosts.
  const isVdcTenant = useIsVdcTenant()
  const [anchorEl, setAnchorEl] = useState<null | HTMLElement>(null)
  const [tasks, setTasks] = useState<RunningTask[]>([])
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null)
  const [notificationsEnabled, setNotificationsEnabled] = useState(false)
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | 'unsupported'>('default')

  // The base title is read at mount, not at module load. The white-label
  // browser title is written to document.title by BrandingContext once its
  // fetch resolves, so a snapshot taken at import time restored "PROXCENTER"
  // when the last job ended and wiped the tenant's own title. `browserTitle`
  // is the live value, and the mount-time read only covers the instances
  // that have no white-label title of their own.
  const { branding } = useBranding()
  const [fallbackTitle] = useState(() =>
    typeof document !== 'undefined' ? undecorateTabTitle(document.title) : 'ProxCenter'
  )

  const baseTitle = branding.browserTitle?.trim() || fallbackTitle
  const runningLabel = t('jobs.running').toLowerCase()

  // Référence pour suivre les tâches connues
  const knownTasksRef = useRef<Set<string>>(new Set())
  const previousTasksRef = useRef<RunningTask[]>([])
  const isFirstLoadRef = useRef(true)

  const open = Boolean(anchorEl)

  // SWR hook for running tasks - polls faster when menu is open
  const { data: tasksResponse, isLoading: loading } = useRunningTasks()

  // Recent changes hook
  const { data: changesResponse } = useRecentChanges(5)
  const recentChanges: RecentChange[] = changesResponse?.data || []

  // Rolling updates are a cluster-wide / provider concern (rolling reboot
  // of all PVE nodes for an upgrade). Tenant admins can't act on them and
  // exposing them re-leaks node names, so we hide the section entirely
  // for non-providers.
  const { currentTenant, loading: tenantLoading } = useTenant()
  const isProviderTenant = !tenantLoading && currentTenant?.id === 'default'
  const { activeUpdates: rawActiveUpdates, openMonitor } = useRollingUpdates()
  const activeUpdates = isProviderTenant ? rawActiveUpdates : []

  // Template/blueprint deployments minimized from the wizard. Already
  // tenant-scoped by getSessionPrisma in the API; we surface them here
  // so a tenant who minimized the deploy dialog can re-enter it.
  const { data: deploymentsResponse } = useActiveDeployments()
  const activeDeployments: any[] = Array.isArray(deploymentsResponse?.data) ? deploymentsResponse.data : []
  const router = useRouter()

  // Migrations under way (any pipeline, waiting ones included), the same list
  // the ProxCenter task bar reads: one SWR key, so no extra poll. A big wave
  // shows its first rows, the rest on demand.
  const { data: sharedResponse } = useSharedTasks()
  const migrations = activeMigrations(sharedResponse?.data ?? [])
  const [allMigrations, setAllMigrations] = useState(false)
  const shownMigrations = allMigrations ? migrations : migrations.slice(0, MIGRATIONS_SHOWN)
  // A click opens the dialog the run was started from, like the task bar
  // (lib/migration/migrationJobOpen): migrate dialog, or batch follow-up.
  const { restoreTask } = useProxCenterTasks()

  // Sync SWR data to local state and handle notifications
  useEffect(() => {
    if (!tasksResponse?.data) return

    const newTasks: RunningTask[] = tasksResponse.data
    const currentTaskIds = new Set(newTasks.map(t => t.id))
    const previousTaskIds = knownTasksRef.current

    // Ne pas notifier au premier chargement
    if (!isFirstLoadRef.current && notificationsEnabled) {
      // Détecter les nouvelles tâches
      for (const task of newTasks) {
        if (!previousTaskIds.has(task.id)) {
          // Nouvelle tâche - notification système
          sendNotification(`🚀 ${task.typeLabel}`, {
            body: [task.entity || (isVdcTenant ? '' : task.node), task.connectionName].filter(Boolean).join(' - '),
            tag: `task-start-${task.id}`
          })

          // Faire clignoter le titre de l'onglet
          startTitleBlink(t('tasks.notifications.newTask', { type: task.typeLabel }), baseTitle)
        }
      }

      // Détecter les tâches terminées
      for (const prevTask of previousTasksRef.current) {
        if (!currentTaskIds.has(prevTask.id)) {
          // Tâche terminée - notification système
          sendNotification(`✅ ${t('tasks.notifications.taskCompleted', { type: prevTask.typeLabel })}`, {
            body: [prevTask.entity || (isVdcTenant ? '' : prevTask.node), prevTask.connectionName].filter(Boolean).join(' - '),
            tag: `task-end-${prevTask.id}`
          })

          // Faire clignoter le titre
          startTitleBlink(t('tasks.notifications.completed', { type: prevTask.typeLabel }), baseTitle)
        }
      }
    }

    isFirstLoadRef.current = false

    // Mettre à jour les références
    knownTasksRef.current = currentTaskIds
    previousTasksRef.current = newTasks

    setTasks(newTasks)
    setLastUpdate(new Date())
    // baseTitle only feeds startTitleBlink here. Re-running on a branding
    // change is harmless: knownTasksRef already holds the same ids, so no
    // task reads as new or finished a second time.
  }, [tasksResponse?.data, notificationsEnabled, t, baseTitle])

  // Vérifier la permission au chargement
  useEffect(() => {
    if (isNotificationSupported()) {
      setNotificationPermission(Notification.permission)
      const saved = localStorage.getItem('tasksNotificationsEnabled')

      if (saved === 'true' && Notification.permission === 'granted') {
        setNotificationsEnabled(true)
      }
    } else {
      setNotificationPermission('unsupported')
    }
  }, [])

  // Sauvegarder la préférence
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('tasksNotificationsEnabled', String(notificationsEnabled))
    }
  }, [notificationsEnabled])

  const applyTabTitle = useCallback(() => {
    if (typeof document === 'undefined') return

    document.title = buildTabTitle(tasks, baseTitle, runningLabel)
  }, [tasks, baseTitle, runningLabel])

  // Mettre à jour le titre quand les tâches changent
  useEffect(() => {
    applyTabTitle()

    return () => {
      // Restaurer le titre original quand le composant est démonté
      if (typeof document !== 'undefined') {
        document.title = baseTitle
      }

      stopTitleBlink()
    }
  }, [applyTabTitle, baseTitle])

  // Arrêter le clignotement quand la fenêtre est focus
  useEffect(() => {
    const handleFocus = () => {
      stopTitleBlink()
      applyTabTitle()
    }

    window.addEventListener('focus', handleFocus)

return () => window.removeEventListener('focus', handleFocus)
  }, [applyTabTitle])

  // Mettre à jour les durées toutes les secondes quand le menu est ouvert
  useEffect(() => {
    if (!open || tasks.length === 0) return

    const interval = setInterval(() => {
      setTasks(prev => prev.map(task => ({
        ...task,
        durationSec: Math.floor((Date.now() - new Date(task.startTime).getTime()) / 1000)
      })))
    }, 1000)

    return () => clearInterval(interval)
  }, [open, tasks.length])

  const handleToggleNotifications = async () => {
    if (!notificationsEnabled) {
      const granted = await requestNotificationPermission()

      if (granted) {
        setNotificationPermission('granted')
        setNotificationsEnabled(true)
        sendNotification(t('tasks.notifications.enabled'), {
          body: t('tasks.notifications.enabledBody'),
          tag: 'notifications-enabled'
        })
      } else {
        setNotificationPermission(Notification.permission)
      }
    } else {
      setNotificationsEnabled(false)
    }
  }

  const handleClick = (event: React.MouseEvent<HTMLElement>) => {
    setAnchorEl(event.currentTarget)

    // Arrêter le clignotement quand on ouvre le menu
    stopTitleBlink()
    applyTabTitle()
  }

  const handleClose = () => {
    setAnchorEl(null)
  }

  const taskCount = tasks.length + activeUpdates.length + activeDeployments.length + migrations.length

  return (
    <>
      <Tooltip title={taskCount > 0 ? `${taskCount} ${t('jobs.running').toLowerCase()}` : t('common.noData')}>
        <IconButton size="small" onClick={handleClick}>
          <Badge
            badgeContent={taskCount}
            color="primary"
            max={99}
            sx={{
              '& .MuiBadge-badge': {
                fontSize: '0.65rem',
                height: 16,
                minWidth: 16,
                padding: '0 4px',
              }
            }}
          >
            {taskCount > 0 ? (
              // An SVG ring, not a spinning icon font glyph: those are a filled
              // box behind a mask, whose edges can show while it turns.
              <Box component="span" sx={{ display: 'inline-flex', p: '0.125em' }}>
                <CircularProgress color="inherit" size="0.75em" thickness={4.9} disableShrink aria-label={t('jobs.running')} />
              </Box>
            ) : (
              <i className="ri-play-list-line" />
            )}
          </Badge>
        </IconButton>
      </Tooltip>

      <Menu
        anchorEl={anchorEl}
        open={open}
        onClose={handleClose}
        slotProps={{ paper: {
          sx: {
            width: 380,
            maxHeight: 500,
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
          }
        } }}
        transformOrigin={{ horizontal: 'right', vertical: 'top' }}
        anchorOrigin={{ horizontal: 'right', vertical: 'bottom' }}
      >
        {/* Header */}
        <Box sx={{ px: 2, py: 1.5, borderBottom: 1, borderColor: 'divider' }}>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className="ri-play-list-line" style={{ fontSize: 18 }} />
              <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                {t('jobs.running')}
              </Typography>
              {taskCount > 0 && (
                <Chip label={taskCount} size="small" color="primary" sx={{ height: 20, fontSize: '0.7rem' }} />
              )}
            </Box>
            {loading && <CircularProgress size={16} sx={{ ml: 1 }} />}
          </Box>

          {/* Toggle notifications */}
          {notificationPermission !== 'unsupported' && (
            <Box sx={{ mt: 1, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <Typography variant="caption" sx={{ opacity: 0.7, display: 'flex', alignItems: 'center', gap: 0.5 }}>
                <i className="ri-notification-3-line" style={{ fontSize: 14 }} />
                {t('notifications.title')}
              </Typography>
              <Switch
                size="small"
                checked={notificationsEnabled}
                onChange={handleToggleNotifications}
                disabled={notificationPermission === 'denied'}
              />
            </Box>
          )}
          {notificationPermission === 'denied' && (
            <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5 }}>
              {t('tasks.notifications.browserBlocked')}
            </Typography>
          )}
        </Box>

        {/* Tasks list */}
        <Box sx={{ flex: 1, overflow: 'auto' }}>
          {tasks.length === 0 ? (taskCount > 0 ? null : (
            <Box sx={{ px: 2, py: 4, textAlign: 'center' }}>
              <i className="ri-check-double-line" style={{ fontSize: 32, opacity: 0.3 }} />
              <Typography variant="body2" sx={{ mt: 1, opacity: 0.6 }}>
                {t('common.noData')}
              </Typography>
            </Box>
          )) : (
            tasks.map((task, idx) => (
              <Box key={task.id}>
                <Box
                  sx={{
                    px: 2,
                    py: 1.5,
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 2,
                    '&:hover': { bgcolor: 'action.hover' }
                  }}
                >
                  {/* Icon with spinner */}
                  <Box sx={{
                    width: 32,
                    height: 32,
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    bgcolor: 'primary.main',
                    color: 'primary.contrastText',
                    borderRadius: 1,
                    position: 'relative'
                  }}>
                    <i className={task.icon} style={{ fontSize: 16 }} />
                    <CircularProgress
                      size={32}
                      thickness={2}
                      sx={{
                        position: 'absolute',
                        color: 'primary.light',
                        opacity: 0.5
                      }}
                    />
                  </Box>

                  {/* Content */}
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
                      <Typography variant="body2" sx={{ fontWeight: 500 }} noWrap>
                        {task.typeLabel}
                      </Typography>
                      <Typography variant="caption" sx={{ opacity: 0.7, flexShrink: 0 }}>
                        {formatDuration(task.durationSec)}
                      </Typography>
                    </Box>

                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                      {task.entity && (
                        <>
                          <Typography variant="caption" sx={{ opacity: 0.8 }}>
                            {task.entity}
                          </Typography>
                          <Typography variant="caption" sx={{ opacity: 0.4 }}>•</Typography>
                        </>
                      )}
                      {!isVdcTenant && (
                        <>
                          <Typography variant="caption" sx={{ opacity: 0.6 }}>
                            {task.node}
                          </Typography>
                          <Typography variant="caption" sx={{ opacity: 0.4 }}>•</Typography>
                        </>
                      )}
                      <Typography variant="caption" sx={{ opacity: 0.6 }} noWrap>
                        {task.connectionName}
                      </Typography>
                    </Box>

                    <Typography variant="caption" sx={{ opacity: 0.5, display: 'block', mt: 0.25 }}>
                      par {task.user}
                    </Typography>
                  </Box>
                </Box>
                {idx < tasks.length - 1 && <Divider />}
              </Box>
            ))
          )}
        </Box>

        {/* Active Rolling Updates */}
        {activeUpdates.length > 0 && (
          <Box>
            <Box sx={{ px: 2, py: 1, borderTop: 1, borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className="ri-refresh-line" style={{ fontSize: 16, opacity: 0.6, animation: 'spin 2s linear infinite' }} />
              <Typography variant="subtitle2" sx={{ fontWeight: 600, opacity: 0.8 }}>
                Rolling Updates
              </Typography>
              <Chip label={activeUpdates.length} size="small" color="warning" sx={{ height: 18, fontSize: '0.65rem' }} />
            </Box>
            {activeUpdates.map((ru, idx) => (
              <Box key={ru.id}>
                <Box
                  sx={{
                    px: 2,
                    py: 1.5,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 2,
                    cursor: 'pointer',
                    '&:hover': { bgcolor: 'action.hover' }
                  }}
                  onClick={() => { openMonitor(ru.id, ru.connection_id); handleClose() }}
                >
                  <Box sx={{
                    width: 32,
                    height: 32,
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    bgcolor: ru.status === 'paused' ? 'warning.main' : 'info.main',
                    color: 'white',
                    borderRadius: 1,
                    position: 'relative'
                  }}>
                    <i className={ru.status === 'paused' ? 'ri-pause-fill' : 'ri-download-cloud-line'} style={{ fontSize: 16 }} />
                    {ru.status === 'running' && (
                      <CircularProgress size={32} thickness={2} sx={{ position: 'absolute', color: 'info.light', opacity: 0.5 }} />
                    )}
                  </Box>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 500 }}>
                      {t('updates.rollingUpdate')}
                    </Typography>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                      <Chip
                        label={ru.status}
                        size="small"
                        color={ru.status === 'paused' ? 'warning' : 'info'}
                        sx={{ height: 18, fontSize: '0.65rem' }}
                      />
                      <Typography variant="caption" sx={{ opacity: 0.6 }}>
                        {ru.completed_nodes}/{ru.total_nodes} nodes
                      </Typography>
                    </Box>
                  </Box>
                  <i className="ri-arrow-right-s-line" style={{ fontSize: 18, opacity: 0.4 }} />
                </Box>
                {idx < activeUpdates.length - 1 && <Divider />}
              </Box>
            ))}
          </Box>
        )}

        {/* Migrations into Proxmox under way, from any source and any
            pipeline. A click opens the dialog the run was started from. */}
        {migrations.length > 0 && (
          <Box data-testid="tasks-dropdown-migrations">
            <Box sx={{ px: 2, py: 1, borderTop: 1, borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className="ri-arrow-left-right-line" style={{ fontSize: 16, opacity: 0.6 }} />
              <Typography variant="subtitle2" sx={{ fontWeight: 600, opacity: 0.8 }}>
                {t('notifications.migrations')}
              </Typography>
              <Chip label={migrations.length} size="small" color="primary" sx={{ height: 18, fontSize: '0.65rem' }} />
            </Box>
            {shownMigrations.map((m, idx) => {
              const waiting = isWaitingForCutover(m)
              const step = migrationStepText(k => t(k as any), m) ?? m.status
              return (
                <Box key={m.id}>
                  <Box
                    data-testid="tasks-dropdown-migration"
                    sx={{ px: 2, py: 1, display: 'flex', alignItems: 'center', gap: 1.5, cursor: 'pointer', '&:hover': { bgcolor: 'action.hover' } }}
                    onClick={() => {
                      handleClose()
                      openMigration(m, { restore: restoreTask, navigate: url => router.push(url) })
                    }}
                  >
                    <Box sx={{ width: 28, height: 28, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', bgcolor: waiting ? 'warning.main' : 'primary.main', color: 'primary.contrastText', borderRadius: 1, position: 'relative' }}>
                      <i className={waiting ? 'ri-pause-line' : 'ri-arrow-left-right-line'} style={{ fontSize: 15 }} />
                      {!waiting && <CircularProgress size={28} thickness={2} sx={{ position: 'absolute', color: 'primary.light', opacity: 0.5 }} />}
                    </Box>
                    <Typography variant="body2" noWrap sx={{ fontWeight: 500, flex: 1, minWidth: 0 }}>
                      {m.sourceVmName || m.label}
                    </Typography>
                    <Chip label={step} size="small" color={waiting ? 'warning' : 'default'} sx={{ height: 18, fontSize: '0.65rem', maxWidth: 150 }} />
                    <Typography variant="caption" sx={{ opacity: 0.7, width: 32, textAlign: 'right', flexShrink: 0 }}>
                      {`${Math.round(m.progress)}%`}
                    </Typography>
                    <i className="ri-arrow-right-s-line" style={{ fontSize: 18, opacity: 0.4 }} />
                  </Box>
                  {idx < shownMigrations.length - 1 && <Divider />}
                </Box>
              )
            })}
            {migrations.length > shownMigrations.length && (
              <Box
                data-testid="tasks-dropdown-migrations-more"
                sx={{ px: 2, py: 0.75, cursor: 'pointer', '&:hover': { bgcolor: 'action.hover' } }}
                onClick={() => setAllMigrations(true)}
              >
                <Typography variant="caption" color="primary">
                  {t('tasks.shared.moreMigrations', { count: migrations.length - shownMigrations.length })}
                </Typography>
              </Box>
            )}
          </Box>
        )}

        {/* Active deployments — VMs being deployed from a template or
            blueprint. Click navigates to /automation/templates with a
            deployment query param so the wizard reopens at the Progress
            step bound to that deployment id. */}
        {activeDeployments.length > 0 && (
          <Box>
            <Box sx={{ px: 2, py: 1, borderTop: 1, borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className="ri-rocket-2-line" style={{ fontSize: 16, opacity: 0.6 }} />
              <Typography variant="subtitle2" sx={{ fontWeight: 600, opacity: 0.8 }}>
                {t('templates.deploy.title')}
              </Typography>
              <Chip label={activeDeployments.length} size="small" color="primary" sx={{ height: 18, fontSize: '0.65rem' }} />
            </Box>
            {activeDeployments.map((dep, idx) => (
              <Box key={dep.id}>
                <Box
                  sx={{
                    px: 2,
                    py: 1.5,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 2,
                    cursor: 'pointer',
                    '&:hover': { bgcolor: 'action.hover' }
                  }}
                  onClick={() => {
                    router.push(`/automation/templates?deployment=${encodeURIComponent(dep.id)}`)
                    handleClose()
                  }}
                >
                  <Box sx={{
                    width: 32,
                    height: 32,
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    bgcolor: 'primary.main',
                    color: 'primary.contrastText',
                    borderRadius: 1,
                    position: 'relative'
                  }}>
                    <i className="ri-rocket-2-line" style={{ fontSize: 16 }} />
                    <CircularProgress size={32} thickness={2} sx={{ position: 'absolute', color: 'primary.light', opacity: 0.5 }} />
                  </Box>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 500 }} noWrap>
                      {dep.vmName || `VM ${dep.vmid}`}
                    </Typography>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25 }}>
                      <Chip
                        label={t(`templates.deployments.status.${dep.status}` as any)}
                        size="small"
                        sx={{ height: 18, fontSize: '0.65rem' }}
                      />
                      {dep.imageSlug && (
                        <Typography variant="caption" sx={{ opacity: 0.6 }} noWrap>
                          {dep.imageSlug}
                        </Typography>
                      )}
                    </Box>
                  </Box>
                  <i className="ri-arrow-right-s-line" style={{ fontSize: 18, opacity: 0.4 }} />
                </Box>
                {idx < activeDeployments.length - 1 && <Divider />}
              </Box>
            ))}
          </Box>
        )}

        {/* Recent Changes section */}
        {recentChanges.length > 0 && (
          <Box>
            <Box sx={{ px: 2, py: 1, borderTop: 1, borderColor: 'divider', display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className="ri-git-commit-line" style={{ fontSize: 16, opacity: 0.6 }} />
              <Typography variant="subtitle2" sx={{ fontWeight: 600, opacity: 0.8 }}>
                {t('changes.recentChanges')}
              </Typography>
              <Chip label={recentChanges.length} size="small" sx={{ height: 18, fontSize: '0.65rem' }} />
            </Box>
            <Box sx={{ maxHeight: 180, overflow: 'auto' }}>
              {recentChanges.map((change, idx) => (
                <Box key={change.id}>
                  <Box
                    sx={{
                      px: 2,
                      py: 1,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 1.5,
                      '&:hover': { bgcolor: 'action.hover' }
                    }}
                  >
                    <Box sx={{
                      width: 28,
                      height: 28,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      bgcolor: 'action.selected',
                      borderRadius: 1,
                    }}>
                      <i className={resourceTypeIcons[change.resourceType] || 'ri-file-line'} style={{ fontSize: 14 }} />
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                        <i className={changeActionIcons[change.action] || 'ri-edit-line'} style={{ fontSize: 12, opacity: 0.6 }} />
                        <Typography variant="caption" sx={{ fontWeight: 500 }} noWrap>
                          {INFRA_TYPES.has(change.resourceType)
                            ? `${change.resourceType.toUpperCase()} ${change.resourceName || change.resourceId}`
                            : `${change.resourceType.toUpperCase()} ${change.resourceId}${change.resourceName ? ` "${change.resourceName}"` : ''}`}
                        </Typography>
                      </Box>
                      <Typography variant="caption" sx={{ opacity: 0.5, display: 'block' }} noWrap>
                        {change.fields?.length || 0} {(change.fields?.length || 0) === 1 ? t('changes.fieldChanged') : t('changes.fieldsChanged')}
                        {' \u2022 '}{change.connectionName || change.node}
                      </Typography>
                    </Box>
                  </Box>
                  {idx < recentChanges.length - 1 && <Divider />}
                </Box>
              ))}
            </Box>
          </Box>
        )}

        {/* Footer */}
        <Box sx={{ px: 2, py: 1, borderTop: 1, borderColor: 'divider', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant="caption" sx={{ opacity: 0.5 }}>
            {lastUpdate && t('tasks.notifications.lastUpdated', { time: lastUpdate.toLocaleTimeString() })}
          </Typography>
          <Box sx={{ display: 'flex', gap: 1 }}>
            {recentChanges.length > 0 && (
              <Button
                component={Link}
                href="/operations/changes"
                size="small"
                onClick={handleClose}
              >
                {t('changes.viewAll')}
              </Button>
            )}
            <Button
              component={Link}
              href="/operations/events"
              size="small"
              onClick={handleClose}
            >
              {t('common.all')}
            </Button>
          </Box>
        </Box>
      </Menu>

      {/* CSS for spinner animation */}
      <style jsx global>{`
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </>
  )
}
