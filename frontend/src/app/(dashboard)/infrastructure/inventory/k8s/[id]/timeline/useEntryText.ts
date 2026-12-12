'use client'
import { useCallback } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { TimelineEntry } from '@/lib/k8s/server/timeline'
import type { PeriodKey } from '@/lib/k8s/timeline/model'

/** The line of text an entry reads as, in the list and in the timeline's tooltips. */
export function useEntryText(): (e: TimelineEntry) => string {
  const t = useTranslations('kubernetes.history')
  return useCallback((e: TimelineEntry): string => {
    if (e.source === 'event') {
      const repeat = e.count > 1 ? ` (x${e.count})` : ''
      return `${e.reason}: ${e.message}${repeat}`
    }
    if (e.source === 'rollout') {
      if (e.change === 'image') return t('rollout', { revision: e.revision, from: e.previousImages.join(', '), to: e.images.join(', ') })
      return t(e.change === 'restart' ? 'rolloutRestart' : 'rolloutConfig', { revision: e.revision })
    }
    const d = e.details ?? {}
    const key = e.action === 'cordon' && d.unschedulable === false ? 'uncordon' : e.action
    const label = t.has(`action.${key}`)
      ? t(`action.${key}`, { count: Number(d.replicas ?? 0), revision: Number(d.revision ?? 0) })
      : e.action
    return [label, e.status === 'success' ? '' : t('failed'), e.user ? t('by', { user: e.user }) : ''].filter(Boolean).join(' ')
  }, [t])
}

/** Time of day for the short periods, day and time for the long ones (24-hour clock). */
export function useTimeFormat(period: PeriodKey): (ms: number) => string {
  const locale = useLocale()
  const short = period === '1h' || period === '24h'
  const fmt = new Intl.DateTimeFormat(locale, short
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return (ms: number) => fmt.format(new Date(ms))
}
