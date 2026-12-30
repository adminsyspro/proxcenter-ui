'use client'

import { useMemo, useState } from 'react'

import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, IconButton, MenuItem, TextField, Typography } from '@mui/material'
import { useFormatter, useTranslations } from 'next-intl'

import AppDialogTitle from '@/components/ui/AppDialogTitle'
import { isCephInventory, isCrushMap, isStretchReading, normalizeCephInventory } from '@/lib/ceph/shape'
import type { CrushMap } from '@/lib/ceph/siteTolerance'
import { declaredSites, readinessCounts, sitesChosen, stretchNodes, stretchReadiness, type Readiness, type ReadinessItem, type SiteChoice, type SiteChoices, type StretchNode, type StretchReading } from '@/lib/ceph/stretchReadiness'
import type { CephInventory } from '@/lib/ceph/types'

import { fetchCockpitShaped } from './hooks/cockpitFetch'
import { SMALL_SELECT_SX } from './provisionUi'
import { HostGlyph, TABULAR, usePercent } from './ui'

/*
   "Would Ceph accept stretch mode here, and what is missing?" The administrator says where each
   node stands, the check reads the cluster once, and the answer follows any later change of the
   sites. Reads only: nothing is applied and the sites are forgotten when the dialog closes.
*/

export const STRETCH_NODES_PAGE = 10
/** More names than this are counted instead of listed. */
const MAX_NAMES = 3
const PLACES: SiteChoice[] = ['a', 'b', 'tie']

/** One reading of the cluster: every figure of the answer comes from the same moment. */
interface Snapshot {
  inventory: CephInventory
  crush: CrushMap
  reading: StretchReading
  at: Date
}

const LEVEL: Record<Readiness['level'], { icon: string; color: string }> = {
  ready: { icon: 'ri-shield-check-line', color: 'success.main' },
  warnings: { icon: 'ri-alert-line', color: 'warning.main' },
  unknown: { icon: 'ri-question-line', color: 'text.disabled' },
  notReady: { icon: 'ri-alert-line', color: 'error.main' },
}

type Mark = { icon: string; color: string }
type Marks = Record<ReadinessItem['state'], Mark>
const OK: Mark = { icon: 'ri-checkbox-circle-fill', color: 'success.main' }
const WARN: Mark = { icon: 'ri-alert-fill', color: 'warning.main' }
const REFUSED: Mark = { icon: 'ri-close-circle-fill', color: 'error.main' }
const UNKNOWN: Mark = { icon: 'ri-question-line', color: 'text.disabled' }
const TODO: Mark = { icon: 'ri-checkbox-blank-circle-line', color: 'text.disabled' }
const BLOCKING: Marks = { ok: OK, warn: WARN, fail: REFUSED, unknown: UNKNOWN }
const RECOMMENDED: Marks = { ok: OK, warn: WARN, fail: WARN, unknown: UNKNOWN }
const STEPS: Marks = { ok: OK, warn: TODO, fail: TODO, unknown: UNKNOWN }

/** Two weights that differ must not read the same: an older Ceph refuses a difference of one hundred-thousandth. */
function weightDigits({ a, b }: ReadinessItem['values']): number {
  return typeof a === 'number' && typeof b === 'number' && a.toFixed(2) === b.toFixed(2) ? 5 : 2
}

/** The sentence of a check, its names shortened and its figures in the language of the user. */
function useItemText() {
  const t = useTranslations('cephCockpit')
  const k = useTranslations('cephCockpit.stretch')
  const format = useFormatter()
  const percent = usePercent()

  const names = (list: string[]) => {
    const shown = list.slice(0, MAX_NAMES).join(t('ui.listSeparator'))

    return list.length > MAX_NAMES ? t('overview.sites.more', { names: shown, count: list.length - MAX_NAMES }) : shown
  }

  return ({ id, text, values }: ReadinessItem): string => {
    if (text === 'unread') return k('unread')

    // Both latencies read the same; only the reason why no node could be asked differs.
    const sentences = id === 'tieLatency' && text !== 'no-address' ? 'latency' : id
    const out: Record<string, string | number> = {}

    for (const [key, v] of Object.entries(values)) {
      if (Array.isArray(v)) out[key] = names(v)
      else if (key === 'site') out[key] = k(`place.${v}`)
      else if (key === 'type') out[key] = t(`crush.domain.${v}`, { count: 1 })
      else if (key === 'ratio') out[key] = percent(Number(v), 0)
      else if (id === 'weight') out[key] = format.number(Number(v), { maximumFractionDigits: weightDigits(values) })
      else if (sentences === 'latency') out[key] = format.number(Number(v), { maximumFractionDigits: Number(v) < 1 ? 2 : 1 })
      else out[key] = v
    }

    return k(`item.${sentences}.${text}`, out)
  }
}

function Items({ title, items, marks }: Readonly<{ title: string; items: ReadinessItem[]; marks: Marks }>) {
  const k = useTranslations('cephCockpit.stretch')
  const textOf = useItemText()

  if (items.length === 0) return null

  return (
    <Box>
      <Typography component='h4' sx={{ fontSize: 12, fontWeight: 600, color: 'text.secondary', mb: 1.5 }}>{title}</Typography>
      {items.map(i => (
        <Box
          key={i.id}
          data-testid={`stretch-item-${i.id}`}
          data-state={i.state}
          sx={{ display: 'grid', gridTemplateColumns: { xs: '16px minmax(0, 1fr)', sm: '16px 210px minmax(0, 1fr)' }, alignItems: 'center', columnGap: 2, minHeight: 34, py: 1, borderTop: '1px solid', borderColor: 'divider', fontSize: 13 }}
        >
          <Box component='i' role='img' aria-label={k(`state.${i.state}`)} className={marks[i.state].icon} sx={{ fontSize: 16, lineHeight: 1, color: marks[i.state].color }} />
          <Box component='span' sx={{ fontWeight: 600 }}>{k(`item.${i.id}.label`)}</Box>
          <Box component='span' sx={{ color: 'text.secondary', gridColumn: { xs: 2, sm: 'auto' }, ...TABULAR }}>{textOf(i)}</Box>
        </Box>
      ))}
    </Box>
  )
}

function Answer({ readiness }: Readonly<{ readiness: Readiness }>) {
  const k = useTranslations('cephCockpit.stretch')
  const { level, required, before, recommended, steps } = readiness
  const counts = readinessCounts(readiness)
  const detail: Record<Readiness['level'], string> = {
    ready: k('detail.ready', { steps: steps.length }),
    warnings: k('detail.warnings', { count: counts.warnings }),
    unknown: k('detail.unknown', { count: counts.unknown }),
    notReady: k('detail.notReady', { count: counts.notReady }),
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Box role='status' data-testid='stretch-verdict' data-level={level} sx={{ display: 'flex', alignItems: 'center', gap: 3 }}>
        <Box component='i' className={LEVEL[level].icon} aria-hidden sx={{ fontSize: 24, color: LEVEL[level].color }} />
        <Box>
          <Typography component='h3' sx={{ fontSize: 14, fontWeight: 700 }}>{k(`title.${level}`)}</Typography>
          <Typography variant='caption' component='p' sx={{ color: 'text.secondary' }}>{detail[level]}</Typography>
        </Box>
      </Box>
      <Items title={k('group.required')} items={required} marks={BLOCKING} />
      <Items title={k('group.before')} items={before} marks={BLOCKING} />
      <Items title={k('group.recommended')} items={recommended} marks={RECOMMENDED} />
      <Items title={k('group.steps')} items={steps} marks={STEPS} />
    </Box>
  )
}

const NODE_COLUMNS = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 64px 150px', alignItems: 'center', columnGap: 2 } as const

function NodePlaces({ nodes, inventory, choices, onChoose }: Readonly<{
  nodes: StretchNode[]
  inventory: CephInventory
  choices: SiteChoices
  onChoose: (node: string, place: SiteChoice | null) => void
}>) {
  const t = useTranslations('cephCockpit')
  const k = useTranslations('cephCockpit.stretch')
  const [page, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(nodes.length / STRETCH_NODES_PAGE))
  const current = Math.min(page, pages - 1)
  const from = current * STRETCH_NODES_PAGE

  return (
    <Box>
      <Typography component='h3' sx={{ fontSize: 14, fontWeight: 700 }}>{k('sites')}</Typography>
      <Typography variant='caption' component='p' sx={{ color: 'text.secondary', mb: 3 }}>{k('sitesHint')}</Typography>
      <Box sx={{ ...NODE_COLUMNS, fontSize: 12, fontWeight: 600, color: 'text.secondary', pb: 1.5 }}>
        <span>{k('node')}</span>
        <span>{k('osds')}</span>
        <span>{k('site')}</span>
      </Box>
      {nodes.slice(from, from + STRETCH_NODES_PAGE).map(({ node, osds }) => (
        <Box key={node} data-testid='stretch-node' data-node={node} sx={{ ...NODE_COLUMNS, minHeight: 46, borderTop: '1px solid', borderColor: 'divider' }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
            <HostGlyph host={node} inventory={inventory} />
            <Typography noWrap title={node} sx={{ fontSize: 13, fontWeight: 600 }}>{node}</Typography>
          </Box>
          <Box component='span' sx={{ fontSize: 12.5, color: 'text.secondary', ...TABULAR }}>{osds}</Box>
          <TextField
            select
            size='small'
            value={choices[node] ?? ''}
            onChange={e => onChoose(node, (e.target.value || null) as SiteChoice | null)}
            slotProps={{ select: { displayEmpty: true, SelectDisplayProps: { 'aria-label': k('siteOf', { node }) } } }}
            sx={SMALL_SELECT_SX}
          >
            <MenuItem value=''>{k('place.none')}</MenuItem>
            {PLACES.map(p => <MenuItem key={p} value={p}>{k(`place.${p}`)}</MenuItem>)}
          </TextField>
        </Box>
      ))}
      {pages > 1 && (
        <Box data-testid='stretch-pager' sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1, pt: 1.5, borderTop: '1px solid', borderColor: 'divider' }}>
          <Typography variant='caption' sx={{ color: 'text.secondary', ...TABULAR }}>
            {t('osd.pager.range', { from: from + 1, to: Math.min(nodes.length, from + STRETCH_NODES_PAGE), total: nodes.length })}
          </Typography>
          <IconButton size='small' aria-label={t('osd.pager.prev')} disabled={current === 0} onClick={() => setPage(current - 1)}><i className='ri-arrow-left-s-line' /></IconButton>
          <IconButton size='small' aria-label={t('osd.pager.next')} disabled={current >= pages - 1} onClick={() => setPage(current + 1)}><i className='ri-arrow-right-s-line' /></IconButton>
        </Box>
      )}
    </Box>
  )
}

async function readCluster(conn: string, choices: SiteChoices): Promise<Snapshot> {
  const base = `/api/v1/connections/${encodeURIComponent(conn)}/ceph`
  const at = (p: SiteChoice) => Object.keys(choices).filter(n => choices[n] === p).join(',')
  const [inventory, crush, reading] = await Promise.all([
    fetchCockpitShaped(base, isCephInventory),
    fetchCockpitShaped(`${base}/crush`, isCrushMap),
    fetchCockpitShaped(`${base}/stretch-readiness?${new URLSearchParams({ a: at('a'), b: at('b'), ...(at('tie') && { tie: at('tie') }) })}`, isStretchReading),
  ])

  // Ceph always has a root bucket: a map without one was not read.
  if (crush.buckets.length === 0) throw new Error('empty CRUSH map')

  return { inventory: normalizeCephInventory(inventory), crush, reading, at: new Date() }
}

export default function StretchReadinessDialog({ conn, inventory, crush, nearfull, onClose }: Readonly<{
  conn: string
  inventory: CephInventory
  crush: CrushMap
  nearfull: number
  onClose: () => void
}>) {
  const k = useTranslations('cephCockpit.stretch')
  const tc = useTranslations('common')
  const format = useFormatter()
  // Read once, when the dialog opens: a later refresh of the page must not undo what was chosen.
  const [choices, setChoices] = useState<SiteChoices>(() => declaredSites(inventory, crush))
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const shown = snapshot?.inventory ?? inventory
  const nodes = useMemo(() => stretchNodes(shown), [shown])
  const chosen = sitesChosen(choices)
  const readiness = useMemo(
    () => (snapshot && chosen ? stretchReadiness(snapshot.inventory, snapshot.crush, choices, snapshot.reading, nearfull) : null),
    [snapshot, chosen, choices, nearfull],
  )

  const run = async () => {
    setBusy(true)
    setFailed(false)

    try {
      setSnapshot(await readCluster(conn, choices))
    } catch {
      // An older answer would pass for this one.
      setSnapshot(null)
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  const body = () => {
    if (failed) return <Alert severity='error' data-testid='stretch-error'>{k('error')}</Alert>
    if (readiness) return <Answer readiness={readiness} />

    const hint = chosen ? 'hintRun' : 'hintChoose'

    return (
      <Box data-testid='stretch-hint' sx={{ flex: 1, minHeight: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center', color: 'text.secondary', fontSize: 13 }}>
        {busy ? <CircularProgress size={28} aria-label={k('checking')} /> : k(hint)}
      </Box>
    )
  }

  return (
    <Dialog open onClose={onClose} maxWidth='lg' fullWidth>
      <AppDialogTitle icon={<i className='ri-scales-3-line' style={{ fontSize: 20 }} aria-hidden />} onClose={onClose}>{k('title.dialog')}</AppDialogTitle>
      <DialogContent dividers sx={{ '&&': { p: 0 }, display: 'grid', gridTemplateColumns: { xs: '1fr', md: '400px minmax(0, 1fr)' } }}>
        <Box sx={{ p: 5, borderRight: { md: '1px solid' }, borderColor: { md: 'divider' } }}>
          <NodePlaces nodes={nodes} inventory={shown} choices={choices} onChoose={(node, place) => setChoices(c => ({ ...c, [node]: place }))} />
        </Box>
        <Box aria-busy={busy} sx={{ p: 5, display: 'flex', flexDirection: 'column', opacity: busy && readiness ? 0.5 : 1 }}>{body()}</Box>
      </DialogContent>
      <DialogActions sx={{ '&&': { px: 5, py: 3 } }}>
        <Typography variant='caption' sx={{ color: 'text.secondary', mr: 'auto', ...TABULAR }}>
          {snapshot && k('checkedAt', { time: format.dateTime(snapshot.at, { hour: '2-digit', minute: '2-digit' }) })}
        </Typography>
        <Button onClick={onClose} color='inherit'>{tc('close')}</Button>
        <Button
          variant='contained'
          disabled={!chosen || busy}
          startIcon={busy ? <CircularProgress size={16} /> : <i className={snapshot ? 'ri-refresh-line' : 'ri-play-line'} />}
          onClick={() => void run()}
        >
          {k(snapshot ? 'again' : 'check')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
