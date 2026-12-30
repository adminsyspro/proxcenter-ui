'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Alert, Button } from '@mui/material'

import { GRACE_DAYS, OVER_WINDOW_DAYS } from '@/lib/license/usage/levels'
import type { VdiLicenceView } from '@/lib/vdi/licence'

type Notice = { severity: 'warning' | 'error'; text: string }

/** What the VDI licence has to say, the end of the key first; a tenant only learns that it is exceeded. */
export function useVdiLicenceNotices(licence: VdiLicenceView | null | undefined): Notice[] {
  const t = useTranslations('vdi.licence')
  const locale = useLocale()
  if (!licence) return []
  if (licence.provider === false) return licence.over ? [{ severity: 'error', text: t('overTenant') }] : []
  const { now, licensed, overDays, until, term, level, growthRefused } = licence
  const date = (after: number) => new Intl.DateTimeFormat(locale, { dateStyle: 'short' }).format(new Date(Date.parse(until ?? '') + after * 86_400_000))
  const notices: Notice[] = []
  if (term === 'ended') notices.push({ severity: 'error', text: t('ended', { date: date(0) }) })
  if (term === 'grace') notices.push({ severity: 'warning', text: t('grace', { date: date(0), stop: date(GRACE_DAYS) }) })
  if (licensed === null) return notices
  if (growthRefused === 'licence_over') notices.push({ severity: 'error', text: t('held', { days: overDays, window: OVER_WINDOW_DAYS }) })
  else if (level === 'over') notices.push({ severity: 'error', text: t('over', { now, licensed }) })
  else if (level === 'near') notices.push({ severity: 'warning', text: t('near', { now, licensed }) })
  return notices
}

/** The banners of the VDI licence. `link`: leads to the detail of the licence, from another page. */
export default function VdiLicenceAlert({ licence, link = false }: { licence: VdiLicenceView | null | undefined; link?: boolean }) {
  const t = useTranslations('vdi.licence')
  return useVdiLicenceNotices(licence).map(({ severity, text }) => (
    <Alert
      key={text}
      severity={severity}
      data-testid='vdi-licence-alert'
      sx={{ alignItems: 'center' }}
      action={link ? <Button color='inherit' size='small' href='/settings?tab=license&usage=vdi' sx={{ whiteSpace: 'nowrap' }}>{t('link')}</Button> : undefined}
    >
      {text}
    </Alert>
  ))
}
