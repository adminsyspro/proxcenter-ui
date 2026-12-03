// What the two alert widgets (the alert list and the alert KPI with its
// dialog) both derive from a dashboard alert. Moved here unchanged from their
// own copies.

import type { DashboardAlertItem } from '../types'

type AlertTarget = Pick<DashboardAlertItem, 'entityType' | 'connId' | 'entityId'>

type Translate = (key: string, values?: Record<string, string | number>) => string

/** Where "Go to entity" leads: the node, or the cluster named by the alert's entity. */
export function alertLink(alert: AlertTarget): string | null {
  if (alert.entityType === 'node' && alert.connId && alert.entityId) return `/infrastructure/inventory?selectType=node&selectId=${alert.connId}:${alert.entityId}`
  if (alert.entityType === 'cluster' && alert.entityId) return `/infrastructure/inventory?selectType=cluster&selectId=${alert.entityId}`

  return null
}

/** Where the source line of the detail dialog leads: the node, or the cluster of the alert's connection. */
export function alertEntityLink(alert: AlertTarget): string | null {
  if (alert.entityType === 'node' && alert.connId && alert.entityId) return `/infrastructure/inventory?selectType=node&selectId=${alert.connId}:${alert.entityId}`
  if (alert.entityType === 'cluster' && alert.connId) return `/infrastructure/inventory?selectType=cluster&selectId=${alert.connId}`

  return null
}

/** How long ago an alert was raised. A missing date reads as an invalid one, as `new Date(undefined)` does. */
export function alertTimeAgo(date: string | undefined, t: Translate, nowMs: number = Date.now()): string {
  const diff = Math.floor((nowMs - new Date(date ?? Number.NaN).getTime()) / 1000)

  if (diff < 60) return t('time.justNow')
  if (diff < 3600) return t('time.minutesAgo', { count: Math.floor(diff / 60) })
  if (diff < 86400) return t('time.hoursAgo', { count: Math.floor(diff / 3600) })

  return t('time.daysAgo', { count: Math.floor(diff / 86400) })
}

/** The alert message in the user's language when it carries a key, its raw text otherwise. */
export function translateAlertMessage(alert: Pick<DashboardAlertItem, 'i18nKey' | 'i18nParams' | 'message'> | null | undefined, t: Translate): string | undefined {
  if (alert?.i18nKey) {
    try {
      return t(alert.i18nKey, alert.i18nParams || {})
    } catch {
      return alert.message
    }
  }

  return alert?.message
}
