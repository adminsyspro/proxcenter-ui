'use client'

import React, { useState } from 'react'
import type { ReactNode } from 'react'

import { useRouter } from 'next/navigation'

import { useTranslations } from 'next-intl'
import {
  Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle,
  Divider, IconButton, Table, TableBody, TableCell, TableRow, Typography, useTheme
} from '@mui/material'

import { widgetColors } from './themeColors'
import { formatAlertValue } from '@/lib/alerts/formatAlertValue'

import type { DashboardAlertItem, Translator, WidgetComponentProps } from '../types'
import { alertEntityLink, alertLink, alertTimeAgo } from './alertHelpers'

type AppRouter = ReturnType<typeof useRouter>

/** Node name to online, for the status dots. */
type NodeStatusMap = Record<string, boolean>

interface DetailRow {
  label: string
  value: ReactNode
}

// ─── Entity icon with status dot ─────────────────────────────────────────────
function EntityIcon({ entityType, severity, isDark }: { entityType?: string; severity?: string; isDark: boolean }) {
  const dotColor = severity === 'crit' ? '#f44336' : severity === 'warn' ? '#ff9800' : '#3b82f6'
  const isNode = entityType === 'node'

  const icon = isNode ? null
    : entityType === 'cluster' ? 'ri-server-line'
    : entityType === 'server' ? 'ri-shield-check-line'
    : 'ri-alarm-warning-line'

  return (
    <Box sx={{ position: 'relative', width: 16, height: 16, flexShrink: 0 }}>
      {isNode
        ? <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
        : <i className={icon ?? undefined} style={{ fontSize: '1rem', opacity: 0.7 }} />
      }
      <Box sx={{
        position: 'absolute', bottom: -1, right: -1, width: 6, height: 6, borderRadius: '50%',
        bgcolor: dotColor, border: '1.5px solid', borderColor: isDark ? '#1e1e2d' : '#fff',
      }} />
    </Box>
  )
}

// ─── Detail Dialog ───────────────────────────────────────────────────────────
function NodeLabel({ name, online, isDark }: { name: ReactNode; online: boolean | undefined; isDark: boolean }) {
  return (
    <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
      <Box sx={{ position: 'relative', width: 16, height: 16, flexShrink: 0 }}>
        <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
        <Box sx={{ position: 'absolute', bottom: -1, right: -1, width: 7, height: 7, borderRadius: '50%', bgcolor: online !== false ? '#4caf50' : '#f44336', border: '1.5px solid', borderColor: 'background.paper' }} />
      </Box>
      {name}
    </Box>
  )
}

interface AlertDetailDialogProps {
  alert: DashboardAlertItem | null
  open: boolean
  onClose: () => void
  onNavigate: (() => void) | null
  router: AppRouter
  t: Translator
  nodeStatusMap: NodeStatusMap
  isDark: boolean
}

function AlertDetailDialog({ alert, open, onClose, onNavigate, router, t, nodeStatusMap, isDark }: AlertDetailDialogProps) {
  if (!alert) return null

  const severityConfig: Record<string, { label: string; color: 'error' | 'warning' | 'info' }> = {
    crit: { label: 'CRITICAL', color: 'error' },
    warn: { label: 'WARNING', color: 'warning' },
    info: { label: 'INFO', color: 'info' },
  }

  const cfg = severityConfig[alert.severity] || severityConfig.info

  const entityLink = alertEntityLink(alert)

  const sourceValue = entityLink ? (
    <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
      <Box sx={{ position: 'relative', width: 16, height: 16, flexShrink: 0 }}>
        <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
        <Box sx={{ position: 'absolute', bottom: -1, right: -1, width: 7, height: 7, borderRadius: '50%', bgcolor: nodeStatusMap?.[alert.source] !== false ? '#4caf50' : '#f44336', border: '1.5px solid', borderColor: 'background.paper' }} />
      </Box>
      <Typography
        variant='body2' component='span'
        sx={{ fontSize: '0.9286rem', color: 'primary.main', cursor: 'pointer', '&:hover': { textDecoration: 'underline' } }}
        onClick={() => { router.push(entityLink); onClose() }}
      >
        {alert.source} <i className='ri-external-link-line' style={{ fontSize: '0.7857rem' }} />
      </Typography>
    </Box>
  ) : <NodeLabel name={alert.source} online={nodeStatusMap?.[alert.source]} isDark={isDark} />

  const nodeOnline = (alert.entityName === undefined ? undefined : nodeStatusMap?.[alert.entityName]) ?? nodeStatusMap?.[alert.source]

  const rowCandidates: Array<DetailRow | false | '' | null | undefined> = [
    { label: t('alerts.detail.severity'), value: <Chip size='small' label={cfg.label} color={cfg.color} sx={{ height: 22, fontSize: '0.7857rem' }} /> },
    { label: t('alerts.detail.message'), value: alert.message },
    { label: t('alerts.detail.source'), value: sourceValue },
    { label: t('alerts.detail.sourceType'), value: (alert.sourceType || 'pve').toUpperCase() },
    alert.entityName && { label: t('alerts.detail.entity'), value: alert.entityType === 'node'
      ? <NodeLabel name={alert.entityName} online={nodeOnline} isDark={isDark} />
      : alert.entityName },
    alert.entityType && { label: t('alerts.detail.entityType'), value: alert.entityType },
    alert.metric && { label: t('alerts.detail.metric'), value: alert.metric },
    alert.currentValue != null && { label: t('alerts.detail.currentValue'), value: formatAlertValue(alert.currentValue, alert.unit) },
    alert.threshold != null && { label: t('alerts.detail.threshold'), value: formatAlertValue(alert.threshold, alert.unit) },
    alert.time && { label: t('alerts.detail.time'), value: new Date(alert.time).toLocaleString() },
  ]
  const rows = rowCandidates.filter((row): row is DetailRow => Boolean(row))

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', pb: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className='ri-alarm-warning-line' style={{ fontSize: '1.4286rem' }} />
          {t('alerts.detail.title')}
        </Box>
        <IconButton size='small' onClick={onClose}><i className='ri-close-line' /></IconButton>
      </DialogTitle>
      <Divider />
      <DialogContent sx={{ p: 0 }}>
        <Table size='small'>
          <TableBody>
            {rows.map((row, idx) => (
              <TableRow key={idx}>
                <TableCell sx={{ fontWeight: 600, width: 140, color: 'text.secondary', fontSize: '0.9286rem', border: 'none', py: 1.25, pl: 3 }}>{row.label}</TableCell>
                <TableCell sx={{ fontSize: '0.9286rem', border: 'none', py: 1.25 }}>{row.value}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DialogContent>
      <Divider />
      <DialogActions sx={{ px: 3, py: 1.5 }}>
        {onNavigate && (
          <Button variant='outlined' size='small' startIcon={<i className='ri-external-link-line' />} onClick={() => { onNavigate(); onClose() }}>
            {t('alerts.detail.goToEntity')}
          </Button>
        )}
        <Button onClick={onClose} size='small'>{t('alerts.detail.close')}</Button>
      </DialogActions>
    </Dialog>
  )
}

// ─── Main Widget ─────────────────────────────────────────────────────────────
function AlertsListWidget({ data }: WidgetComponentProps) {
  const t = useTranslations()
  const router = useRouter()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const c = widgetColors(isDark)
  const [selectedAlert, setSelectedAlert] = useState<DashboardAlertItem | null>(null)

  const alerts = data?.alerts || []

  // Build node name -> online status map
  const nodeStatusMap: NodeStatusMap = {}

  for (const n of (data?.nodes || [])) {
    nodeStatusMap[n.name] = n.status === 'online'
  }

  const timeAgo = (date: string | undefined) => alertTimeAgo(date, t)

  function getSeverityColor(severity: string) {
    if (severity === 'crit') return '#f44336'
    if (severity === 'warn') return '#ff9800'
    
return '#3b82f6'
  }

  const darkCard = {
    bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
    border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
    borderRadius: 'var(--proxcenter-card-radius)', p: 1.5,
    transition: 'border-color 0.2s, box-shadow 0.2s',
    '&:hover': { borderColor: c.surfaceActive, boxShadow: isDark ? '0 2px 8px rgba(0,0,0,0.3)' : '0 2px 8px rgba(0,0,0,0.08)' },
  }

  const selectedLink = selectedAlert && alertLink(selectedAlert)

  if (alerts.length === 0) {
    return (
      <Box sx={{ height: '100%', ...darkCard, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, opacity: 0.65 }}>
          <i className='ri-checkbox-circle-line' style={{ fontSize: '1.2857rem', color: '#4caf50' }} />
          <Typography sx={{ fontSize: '0.8571rem' }}>{t('alerts.noActiveAlerts')}</Typography>
        </Box>
      </Box>
    )
  }

  return (
    <>
      <Box sx={{ height: '100%', ...darkCard, overflow: 'auto' }}>
        {alerts.map((alert, idx) => {
          const sevColor = getSeverityColor(alert.severity)
          const sevLabel = alert.severity === 'crit' ? 'CRIT' : alert.severity === 'warn' ? 'WARN' : 'INFO'

          return (
            <Box
              key={idx}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => setSelectedAlert(alert)}
              sx={{
                display: 'flex', alignItems: 'center', gap: 0.75,
                px: 0.75, py: 0.6,
                borderBottom: idx < alerts.length - 1 ? `1px solid ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'}` : 'none',
                cursor: 'pointer',
                '&:hover': { bgcolor: isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.04)' },
              }}
            >
              {/* Severity badge */}
              <Box sx={{
                px: 0.5, py: 0.1, borderRadius: 0.5, flexShrink: 0,
                bgcolor: `${sevColor}18`, color: sevColor,
                fontSize: '0.5714rem', fontWeight: 800, fontFamily: '"JetBrains Mono", monospace', lineHeight: 1.4,
              }}>
                {sevLabel}
              </Box>

              {/* Message */}
              <Typography sx={{ fontSize: '0.7857rem', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: 1 }}>
                {alert.message}
              </Typography>

              {/* Source with Proxmox logo + node online status dot */}
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.4, flexShrink: 0 }}>
                <Box sx={{ position: 'relative', width: 14, height: 14, flexShrink: 0 }}>
                  <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={12} height={12} style={{ opacity: 0.7 }} />
                  <Box sx={{ position: 'absolute', bottom: -1, right: -1, width: 5, height: 5, borderRadius: '50%', bgcolor: nodeStatusMap[alert.source] === false ? '#f44336' : '#4caf50', border: '1px solid', borderColor: isDark ? '#1e1e2d' : '#fff' }} />
                </Box>
                <Typography sx={{ fontSize: '0.6429rem', opacity: 0.65, fontFamily: '"JetBrains Mono", monospace', maxWidth: 80, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {alert.source}
                </Typography>
              </Box>

              {/* Time ago */}
              <Typography sx={{ fontSize: '0.6429rem', opacity: 0.5, flexShrink: 0 }}>
                {timeAgo(alert.time)}
              </Typography>
            </Box>
          )
        })}
      </Box>

      <AlertDetailDialog
        alert={selectedAlert}
        open={!!selectedAlert}
        onClose={() => setSelectedAlert(null)}
        onNavigate={selectedLink ? () => router.push(selectedLink) : null}
        router={router}
        t={t}
        nodeStatusMap={nodeStatusMap}
        isDark={isDark}
      />
    </>
  )
}

export default React.memo(AlertsListWidget)
