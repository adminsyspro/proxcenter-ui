'use client'

import type { ReactNode } from 'react'

import type { useTranslations } from 'next-intl'
import { Alert, AlertTitle, Box, Button } from '@mui/material'

import type { AlertAction, LicenseAlert } from '@/lib/license/summary'

import { formatDate, formatDateTime } from './format'

// Values that hold a date: `since` and `next` read with their time.
const DATE_VALUES = new Set(['date', 'until'])
const DATETIME_VALUES = new Set(['since', 'next'])

const ICON: Record<string, string> = {
  quota: 'ri-server-line',
  expired: 'ri-calendar-close-line',
  expiring: 'ri-calendar-event-line',
  expiringPartner: 'ri-calendar-event-line',
  expiredPartner: 'ri-calendar-close-line',
  expiringFile: 'ri-calendar-event-line',
  leaseEnded: 'ri-wifi-off-line',
  syncFailing: 'ri-wifi-off-line',
  syncFailingNoLease: 'ri-wifi-off-line',
  moved: 'ri-arrow-left-right-line',
  movedEnded: 'ri-arrow-left-right-line',
  binding: 'ri-lock-2-line',
  standIn: 'ri-key-2-line',
  cloned: 'ri-file-copy-line',
  revoked: 'ri-plug-2-line',
  identityChanged: 'ri-fingerprint-line',
  clockSkew: 'ri-time-line',
  noLicense: 'ri-inbox-line',
}

// `reason` names a key of settings.licenseTab.primaryProblem, read here.
function formatValues(values: LicenseAlert['values'], locale: string, t: Translate): Record<string, string | number> {
  const out: Record<string, string | number> = {}

  for (const [k, v] of Object.entries(values)) {
    out[k] = k === 'reason' ? t(`settings.licenseTab.primaryProblem.${v}`)
      : DATE_VALUES.has(k) ? formatDate(v, locale) : DATETIME_VALUES.has(k) ? formatDateTime(v, locale) : v
  }

  return out
}

type Translate = ReturnType<typeof useTranslations>

// A function runs the action, a string is a link opened in a new tab.
export type LicenseAlertHandlers = Partial<Record<AlertAction, string | (() => unknown)>>

interface LicenseAlertsProps {
  alerts: LicenseAlert[]
  t: Translate
  locale: string
  busy: boolean
  handlers: LicenseAlertHandlers
  details?: Partial<Record<string, ReactNode>>
}

// handlers: { addNodes, excludeCluster, renew, sync, requestFile,
// resetIdentity, reconnect, openAccount }, each a function or an href string.
// An action with no handler here is not offered (excludeCluster needs the
// multi-license orchestrator).
// details: optional extra content per alert id, shown under its text.
export default function LicenseAlerts({ alerts, t, locale, busy, handlers, details = {} }: LicenseAlertsProps) {
  if (alerts.length === 0) return null

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mb: 2 }}>
      {alerts.map((a, i) => {
        const values = formatValues(a.values, locale, t)
        const actions = a.actions.filter(action => handlers[action] !== undefined)

        return (
          <Alert
            key={`${a.id}-${i}`}
            severity={a.severity}
            icon={<i className={ICON[a.id] || 'ri-error-warning-line'} style={{ fontSize: 18 }} />}
            sx={{ py: 0.75, alignItems: 'center', '& .MuiAlert-message': { fontSize: '0.8125rem', lineHeight: 1.5 } }}
            action={actions.length > 0 && (
              <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', alignSelf: 'center', flexWrap: 'wrap' }}>
                {actions.map(action => {
                  const h = handlers[action]
                  const common = { size: 'small', variant: 'outlined', color: a.severity, disabled: busy && typeof h === 'function' } as const

                  return typeof h === 'string'
                    ? <Button key={action} {...common} href={h} target='_blank' rel='noopener noreferrer'>{t(`settings.licenseTab.actions.${action}`)}</Button>
                    : <Button key={action} {...common} onClick={h}>{t(`settings.licenseTab.actions.${action}`)}</Button>
                })}
              </Box>
            )}
          >
            <AlertTitle sx={{ fontWeight: 600, fontSize: '0.875rem', mb: 0.25 }}>{t(`settings.licenseTab.alerts.${a.id}.title`, values)}</AlertTitle>
            {t(`settings.licenseTab.alerts.${a.id}.body`, values)}
            {details[a.id] && <Box sx={{ mt: 1.5 }}>{details[a.id]}</Box>}
          </Alert>
        )
      })}
    </Box>
  )
}
