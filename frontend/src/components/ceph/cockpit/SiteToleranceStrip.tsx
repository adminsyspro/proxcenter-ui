'use client'

import type { ReactNode } from 'react'

import { Box, Card, Skeleton, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import type { HaMemory } from '@/lib/ceph/siteHaMemory'
import { corosyncMargin, type Check, type SiteVerdict } from '@/lib/ceph/siteTolerance'
import type { CephInventory } from '@/lib/ceph/types'

import HaMemoryFact from './HaMemoryFact'
import type { SiteToleranceState } from './hooks/useSiteTolerance'
import { StateDot, TABULAR } from './ui'

/*
   The answer to "can this cluster lose a site now?", under the tiles of the overview: the
   verdict and its reason on the left, the figures it rests on at the right. Drawn only for a
   cluster spread over several sites.
*/

const LOOK: Record<SiteVerdict['level'], { icon: string; color: string }> = {
  ok: { icon: 'ri-shield-check-line', color: 'success.main' },
  noMemory: { icon: 'ri-alert-line', color: 'warning.main' },
  rebuilding: { icon: 'ri-loop-right-line', color: 'warning.main' },
  notGuaranteed: { icon: 'ri-alert-line', color: 'warning.main' },
  lost: { icon: 'ri-alert-line', color: 'warning.main' },
  unknown: { icon: 'ri-question-line', color: 'text.disabled' },
}
const DOT = { ok: 'ok', fail: 'warn', unknown: 'muted' } as const
/** More pool names than this are counted instead of listed. */
const MAX_NAMES = 3

function Fact({ id, label, state, children }: Readonly<{ id: string; label: string; state: Check['state']; children: ReactNode }>) {
  return (
    <Box data-testid={`site-fact-${id}`} data-state={state} sx={{ px: 2, borderLeft: '1px solid', borderColor: 'divider', whiteSpace: 'nowrap', '&:last-of-type': { pr: 0 } }}>
      <Typography component='div' variant='caption' sx={{ color: 'text.secondary' }}>{label}</Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 13, fontWeight: 600, ...TABULAR }}>
        <StateDot state={DOT[state]} size={8} />
        {children}
      </Box>
    </Box>
  )
}

type Translate = (key: string, values?: Record<string, string | number>) => string
type ListNames = (names: string[]) => string

/** What would fail with the loss of a site. */
function failReasons({ pools, mons, corosync }: SiteVerdict, k: Translate, list: ListNames): string[] {
  const out: string[] = []

  if (pools.state === 'fail') out.push(k('reason.poolsFail', { site: pools.site ?? '', pools: list(pools.names), count: pools.names.length }))
  if (mons.state === 'fail') out.push(k('reason.monsFail', { site: mons.site ?? '' }))
  if (corosync.state === 'fail') out.push(k('reason.corosyncFail', { site: corosync.site ?? '' }))

  return out
}

/** What is missing to tell. */
function unknownReasons({ pools, mons, corosync }: SiteVerdict, inventory: CephInventory, k: Translate, list: ListNames): string[] {
  const out: string[] = []
  const votersReason = (check: Check, unread: string) => (check.names.length > 0 ? k('reason.placeUnknown', { names: list(check.names) }) : k(unread))

  if (inventory.unread?.includes('osds')) out.push(k('reason.osdsUnread'))
  if (inventory.unread?.includes('pools')) out.push(k('reason.poolsUnread'))
  if (pools.unread.length > 0) out.push(k('reason.poolsUnknown', { pools: list(pools.unread) }))
  if (mons.state === 'unknown') out.push(votersReason(mons, 'reason.monsUnread'))
  if (corosync.state === 'unknown') out.push(inventory.corosync?.qdevice ? k('reason.qdevice') : votersReason(corosync, 'reason.corosyncUnread'))

  return out
}

/** What a green verdict says of the HA guests. */
const okDetail = (ha: HaMemory | null): string => ({ ok: 'detail.okMemory', none: 'detail.okNoHa', fail: 'detail.ok', unknown: 'detail.ok' })[ha?.state ?? 'unknown']

/** State of the stretch mode; a site down wins over the recovery. */
function stretchStateOf(stretch: CephInventory['stretch']): 'degraded' | 'recovering' | 'healthy' {
  if (stretch?.degraded) return 'degraded'

  return stretch?.recovering ? 'recovering' : 'healthy'
}

/** The three facts and, on a stretch cluster, the state of its mode. */
function Facts({ inventory, verdict, stretched }: Readonly<{ inventory: CephInventory; verdict: SiteVerdict; stretched: boolean }>) {
  const t = useTranslations('cephCockpit')
  const k: Translate = (key, values) => t(`overview.sites.${key}`, values)
  const { level } = verdict
  const pools = inventory.pools.list.length
  const votes = inventory.corosync
  const stretchState = stretchStateOf(inventory.stretch)

  const poolsFact = (check: SiteVerdict['pools']): string => {
    // The rules protect the pools again only once every copy is back.
    if (level === 'rebuilding') return k('fact.copiesMissing')
    if (inventory.unread?.length) return t('overview.missing')

    return k('fact.protected', { count: pools - check.names.length - check.unread.length, total: pools })
  }
  // With a site down the majority still there is a fact, not a margin: the figure is orange.
  const down = (check: Check): Check['state'] => (level === 'lost' && check.state === 'ok' ? 'fail' : check.state)

  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', rowGap: 1 }}>
      {stretched && <Fact id='stretch' label={k('fact.stretch')} state={stretchState === 'healthy' ? 'ok' : 'fail'}>{k(`stretch.${stretchState}`)}</Fact>}
      <Fact id='pools' label={k('fact.pools')} state={level === 'rebuilding' ? 'fail' : verdict.pools.state}>{poolsFact(verdict.pools)}</Fact>
      <Fact id='mons' label={k('fact.mons')} state={down(verdict.mons)}>{`${inventory.monitors.inQuorum}/${inventory.monitors.total}`}</Fact>
      <Fact id='corosync' label={k('fact.corosync')} state={down(verdict.corosync)}>
        {votes && votes.nodes.length > 0
          ? k('fact.votes', { count: votes.nodes.reduce((n, v) => n + (v.online ? v.votes : 0), 0), total: votes.nodes.reduce((n, v) => n + v.votes, 0) })
          : t('overview.missing')}
      </Fact>
      {verdict.ha && <HaMemoryFact ha={verdict.ha} />}
    </Box>
  )
}

export default function SiteToleranceStrip({ inventory, state }: Readonly<{ inventory: CephInventory; state: SiteToleranceState }>) {
  const t = useTranslations('cephCockpit')
  const { layout, verdict } = state

  if (state.loading) return <Skeleton data-testid='site-tolerance-loading' variant='rounded' height={66} />
  if (!state.failed && (!layout || !verdict)) return null

  const k = (key: string, values?: Record<string, string | number>) => t(`overview.sites.${key}`, values)
  const list = (names: string[]) => (names.length > MAX_NAMES ? k('more', { names: names.slice(0, MAX_NAMES).join(t('ui.listSeparator')), count: names.length - MAX_NAMES }) : names.join(t('ui.listSeparator')))
  const level = verdict?.level ?? 'unknown'

  const detail = (): string => {
    if (level === 'ok') return k(okDetail(verdict?.ha ?? null))
    if (level === 'rebuilding') return k('detail.rebuilding')
    // The figure on the right says what is missing, and its detail for which site.
    if (level === 'noMemory') return ''
    if (level === 'lost') {
      const down = verdict?.downSites ?? []
      const stopped = (layout?.sites ?? []).filter(s => s.lost && s.nodesUp > 0)
      const lost = [
        ...(down.length > 0 ? [k('detail.lost', { sites: list(down), count: down.length })] : []),
        ...stopped.map(s => k('detail.storageDown', { site: s.name, up: s.nodesUp, total: s.nodes })),
      ].join(' ')

      return corosyncMargin(inventory) === 0 ? `${lost} ${k('detail.noSpareVote')}` : lost
    }

    if (!verdict) return k('reason.crushUnread')
    const reasons = level === 'notGuaranteed' ? failReasons(verdict, k, list) : unknownReasons(verdict, inventory, k, list)

    return [...new Set(reasons)].join(' ')
  }

  const text = detail()

  return (
    <Card
      variant='outlined'
      data-testid='site-tolerance'
      data-level={level}
      sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.75, px: 2, py: 1.5 }}
    >
      <Box component='i' className={LOOK[level].icon} aria-hidden sx={{ fontSize: 24, color: LOOK[level].color, flex: 'none' }} />
      <Box sx={{ flex: '1 1 320px', minWidth: 0 }}>
        <Typography sx={{ fontSize: 14, fontWeight: 700 }}>{k(`title.${level}`)}</Typography>
        {text && <Typography variant='body2' sx={{ color: 'text.secondary', fontSize: 12.5 }}>{text}</Typography>}
      </Box>
      {verdict && <Facts inventory={inventory} verdict={verdict} stretched={layout?.stretch === true} />}
    </Card>
  )
}
