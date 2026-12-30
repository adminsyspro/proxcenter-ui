'use client'

import { useMemo, useState } from 'react'

import { useLocale, useTranslations } from 'next-intl'
import {
  Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableHead, TableRow,
  ToggleButton, ToggleButtonGroup, Tooltip, Typography, alpha,
} from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { Bar, BarChart, CartesianGrid, Cell, ReferenceLine, Tooltip as RechartsTooltip, XAxis, YAxis } from 'recharts'

import ChartContainer from '@/components/ChartContainer'
import VdiLicenceAlert from '@/components/license/VdiLicenceAlert'
import { useSWRFetch } from '@/hooks/useSWRFetch'
import { daysBefore, dayOf, HISTORY_DAYS, usageLevel, type UsageDay, type UsageKind } from '@/lib/license/usage/levels'
import type { LicenceUsage } from '@/lib/license/usage/read'

import { formatDate } from './format'

export type UsageTarget = { kind: UsageKind; scope: string; name: string; subtitle: string; icon: string }

const RANGES = [30, 90, HISTORY_DAYS] as const
const usageUrl = ({ kind, scope }: UsageTarget, action = '') => `/api/v1/license/usage/${kind}${action}${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`

/** A day without its time zone: it is the same day everywhere. */
const dayText = (day: string, locale: string, dateStyle?: 'short') =>
  new Intl.DateTimeFormat(locale, dateStyle ? { dateStyle, timeZone: 'UTC' } : { day: '2-digit', month: '2-digit', timeZone: 'UTC' }).format(new Date(day))

/** The highest level of each day, red above the licence of now and the one it had; a day that nobody measured leaves its place empty. */
function DaysChart({ days, licensed, range }: { days: UsageDay[]; licensed: number | null; range: number }) {
  const t = useTranslations('settings.licenseTab.usage')
  const locale = useLocale()
  const theme = useTheme()
  const data = useMemo(() => {
    const kept = new Map(days.map(d => [d.day, d]))
    const last = new Date(days.at(-1)?.day ?? dayOf(new Date()))
    return Array.from({ length: range }, (_, i) => dayOf(daysBefore(last, range - 1 - i))).map(day => ({ day, peak: kept.get(day)?.peak ?? null, licensed: kept.get(day)?.licensed ?? 0 }))
  }, [days, range])
  const tick = { fontSize: 10, fill: theme.palette.text.secondary }

  return (
    <Box sx={{ height: 170, minWidth: 0 }} role='img' aria-label={t('byDay')} data-testid='licence-usage-chart'>
      <ChartContainer>
        <BarChart data={data} barCategoryGap={range > 90 ? 0 : '15%'} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray='3 3' stroke={alpha(theme.palette.divider, 0.5)} vertical={false} />
          <XAxis dataKey='day' tickFormatter={d => dayText(d, locale)} minTickGap={36} tick={tick} axisLine={{ stroke: theme.palette.divider }} tickLine={false} />
          <YAxis allowDecimals={false} domain={[0, (max: number) => axisTop(Math.max(max, licensed ?? 0) * 1.1)]} tick={tick} axisLine={false} tickLine={false} width={36} />
          <RechartsTooltip
            cursor={false}
            wrapperStyle={{ backgroundColor: 'transparent', boxShadow: 'none' }}
            content={({ active, payload }) => {
              const d = active ? payload?.[0]?.payload as (typeof data)[number] | undefined : undefined
              return d ? <Box sx={{ bgcolor: 'background.paper', border: 1, borderColor: 'divider', borderRadius: 2, px: 1.5, py: 1, fontSize: 11, color: 'text.primary' }}>{dayText(d.day, locale, 'short')}{' · '}<b>{d.peak}</b></Box> : null
            }}
          />
          <Bar dataKey='peak' radius={range > 90 ? 0 : [3, 3, 0, 0]} maxBarSize={22} isAnimationActive={false}>
            {data.map(d => <Cell key={d.day} fill={licensed !== null && (d.peak ?? 0) > Math.max(licensed, d.licensed) ? theme.palette.error.main : theme.palette.primary.main} fillOpacity={0.85} />)}
          </Bar>
          {licensed !== null && <ReferenceLine y={licensed} stroke={theme.palette.text.primary} strokeDasharray='6 5' />}
        </BarChart>
      </ChartContainer>
    </Box>
  )
}

/** Whole numbers at even distances on the axis. */
const axisTop = (max: number) => (max <= 4 ? Math.max(1, Math.ceil(max)) : Math.ceil(max / 4) * 4)

function Figure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography component='dt' variant='body2' sx={{ color: 'text.secondary' }}>{label}</Typography>
      <Box component='dd' sx={{ m: 0, display: 'flex', alignItems: 'center', gap: 1, minHeight: 40, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{children}</Box>
    </Box>
  )
}

function PartIcon({ kind }: { kind: UsageKind }) {
  const dark = useTheme().palette.mode === 'dark'
  if (kind === 'vdi') return <i className='ri-building-line' aria-hidden='true' style={{ fontSize: 16, opacity: 0.7 }} />
  return <img src={kind === 'kubernetes' ? '/images/kubernetes-logo.svg' : dark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt='' width={16} height={16} />
}

function UsageBody({ target, usage, onReset }: { target: UsageTarget; usage: LicenceUsage; onReset: () => void }) {
  const t = useTranslations('settings.licenseTab.usage')
  const locale = useLocale()
  const [range, setRange] = useState<number>(RANGES[0])
  const { kind } = target
  const { now, licensed, highest, days, parts, vdi } = usage
  const level = usageLevel(now, licensed)
  const color = level === 'over' ? 'error.main' : level === 'near' && kind === 'vdi' ? 'warning.main' : 'text.primary'
  const used = t(kind === 'vdi' ? 'connectedNow' : 'used')
  const amount = (count: number) => t(kind === 'vdi' ? 'users' : 'nodes', { count })

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
      {vdi && <VdiLicenceAlert licence={{ provider: true, ...vdi, now, highest }} />}
      <Box component='dl' sx={{ m: 0, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, minmax(0, 1fr))' }, gap: 2 }}>
        <Figure label={used}><Typography variant='h5' component='span' sx={{ fontWeight: 700, color }}>{now}</Typography></Figure>
        <Figure label={t('allowed')}>
          {licensed !== null
            ? <Typography variant='h5' component='span' sx={{ fontWeight: 700 }}>{licensed}</Typography>
            : <Typography variant='body1' component='span' sx={{ fontWeight: 600, ...(kind === 'vdi' && { color: 'warning.main' }) }}>{t(kind === 'vdi' ? 'noQuantity' : 'unlimited')}</Typography>}
        </Figure>
        <Figure label={t('highest')}>
          <Typography variant='h5' component='span' sx={{ fontWeight: 700 }}>{highest.peak}</Typography>
          <Typography variant='body2' component='span' sx={{ color: 'text.secondary' }}>{t('reachedOn', { date: formatDate(highest.at, locale) })}</Typography>
          <Tooltip title={t('reset')}>
            <IconButton size='small' aria-label={t('resetLabel')} onClick={onReset}><i className='ri-restart-line' style={{ fontSize: 16 }} /></IconButton>
          </Tooltip>
        </Figure>
      </Box>

      <Box>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, mb: 1 }}>
          <Typography variant='subtitle2' sx={{ fontWeight: 600 }}>{t('byDay')}</Typography>
          <ToggleButtonGroup size='small' exclusive value={range} onChange={(_e, v: number | null) => { if (v !== null) setRange(v) }} aria-label={t('byDay')}>
            {RANGES.map(r => <ToggleButton key={r} value={r} sx={{ py: 0.25, px: 1.25, textTransform: 'none' }}>{t(`range.${r}`)}</ToggleButton>)}
          </ToggleButtonGroup>
        </Box>
        <DaysChart days={days} licensed={licensed} range={range} />
      </Box>

      {parts.length > 0 && (
        <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, overflow: 'auto', maxHeight: 280, flexShrink: 0 }}>
          <Table size='small' stickyHeader sx={{ '& tr:last-child td': { borderBottom: 0 } }}>
            <TableHead><TableRow><TableCell>{t(`part.${kind}`)}</TableCell><TableCell sx={{ width: '40%' }}>{used}</TableCell></TableRow></TableHead>
            <TableBody>
              {parts.map(p => (
                <TableRow key={p.id}>
                  <TableCell sx={{ maxWidth: 0 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <PartIcon kind={kind} /><Typography variant='body2' noWrap title={p.name} sx={{ fontWeight: 600 }}>{p.name}</Typography>
                    </Box>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{amount(p.count)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}
    </Box>
  )
}

/** What one licence counts: now, allowed, highest level, by day, and by cluster or tenant. */
export default function LicenseUsageDialog({ target, onClose, onChanged }: { target: UsageTarget | null; onClose: () => void; onChanged?: () => void }) {
  const t = useTranslations('settings.licenseTab.usage')
  const common = useTranslations('common')
  // What was shown stays while the dialog fades out.
  const [shown, setShown] = useState(target)
  if (target && target !== shown) setShown(target)
  const { data, error, mutate } = useSWRFetch<{ data: LicenceUsage }>(target ? usageUrl(target) : null, { refreshInterval: 30_000, keepPreviousData: false })
  const [last, setLast] = useState<{ of: UsageTarget; usage: LicenceUsage } | null>(null)
  if (target && data && (last?.of !== target || last.usage !== data.data)) setLast({ of: target, usage: data.data })
  const usage = last && last.of === shown ? last.usage : null
  const [asking, setAsking] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)

  const close = () => {
    setAsking(false)
    setFailed(false)
    onClose()
  }
  const reset = async () => {
    if (!target) return
    setBusy(true)
    const res = await fetch(usageUrl(target, '/reset'), { method: 'POST' }).catch(() => null)
    setBusy(false)
    setAsking(false)
    setFailed(!res?.ok)
    await mutate()
    onChanged?.()
  }

  return (
    <>
      <Dialog open={!!target} onClose={close} maxWidth='md' fullWidth aria-labelledby='licence-usage-title'>
        {shown && (
          <>
            <DialogTitle component='div' id='licence-usage-header' sx={{ display: 'flex', alignItems: 'center', gap: 1.5, pr: 2 }}>
              <Box sx={{ width: 36, height: 36, borderRadius: 1.5, bgcolor: 'action.hover', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: 'text.secondary' }}>
                <i className={shown.icon} style={{ fontSize: 18 }} aria-hidden='true' />
              </Box>
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography id='licence-usage-title' variant='h6' component='h2' noWrap sx={{ fontWeight: 600, lineHeight: 1.3 }}>{shown.name}</Typography>
                <Typography variant='body2' noWrap sx={{ color: 'text.secondary' }}>{shown.subtitle}</Typography>
              </Box>
              <IconButton onClick={close} aria-label={common('close')} size='small'><i className='ri-close-line' /></IconButton>
            </DialogTitle>
            <DialogContent sx={{ pb: 3 }}>
              {failed && <Alert severity='error' sx={{ mb: 2 }} onClose={() => setFailed(false)}>{t('resetFailed')}</Alert>}
              {usage
                ? <UsageBody target={shown} usage={usage} onReset={() => setAsking(true)} />
                : error
                  ? <Alert severity='error'>{t('unavailable')}</Alert>
                  : <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}><CircularProgress size={24} aria-label={common('loading')} /></Box>}
            </DialogContent>
          </>
        )}
      </Dialog>
      <Dialog open={asking && !!target} onClose={() => setAsking(false)} maxWidth='xs' fullWidth>
        <DialogTitle>{t('resetTitle')}</DialogTitle>
        <DialogContent><Typography variant='body2'>{t('resetBody', { count: usage?.now ?? 0 })}</Typography></DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button variant='outlined' onClick={() => setAsking(false)}>{common('cancel')}</Button>
          <Button variant='contained' disabled={busy} onClick={() => void reset()}>{t('reset')}</Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
