'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, IconButton, InputAdornment, LinearProgress, MenuItem, Select, Table, TableBody, TableCell,
  TableHead, TablePagination, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { COST_AGGREGATES, COST_WINDOWS, type CostAggregate, type CostReport, type CostRow, type CostWindow } from '@/lib/k8s/costs/model'
import { KindIcon } from '../KindIcon'
import { COSTS_ICON, PAGE_SIZES, efficiencyColor, filterCostRows, formatAmount, formatMoney, formatRate, readErrorKey, rowIcon } from './costsUi'
import { CostRatesDialog } from './CostRatesDialog'
import { SMALL_SELECT_SX } from '@/components/settings/destinations/DestinationDialogParts'
import K8sSpinner from '@/components/k8s/K8sSpinner'

const CELL_SX = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const
/** Widths of the fixed columns; the name takes the rest, never less than NAME_MIN (a narrow page scrolls instead). */
const COL = { icon: 36, amount: 84, total: 90, share: 130, efficiency: 110 } as const
const NAME_MIN = 220
const NAMESPACE_MIN = 140

function RowIcon({ row, aggregate }: { row: CostRow; aggregate: CostAggregate }) {
  const icon = rowIcon(row, aggregate)
  const def = icon.kind ? kindByApiKind(icon.kind) : undefined
  return <KindIcon icon={def?.icon ?? icon.remix} iconImg={def?.iconImg} size={16} />
}

/** OpenCost's sharing of the cluster's cost among namespaces, workloads or nodes, over a window. */
export function CostsView({ clusterId, namespace, refreshTick = 0, canManage = false }: { clusterId: string; namespace: string; refreshTick?: number; canManage?: boolean }) {
  const t = useTranslations('kubernetes.costs')
  const locale = useLocale()
  const pager = usePaginationLabels()
  const [period, setPeriod] = useState<CostWindow>('7d')
  const [aggregate, setAggregate] = useState<CostAggregate>('namespace')
  // The last answer and the query it answers: loading while it answers another one.
  const [loaded, setLoaded] = useState<{ key: string; report: CostReport | null; error: string | null } | null>(null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  const [ratesOpen, setRatesOpen] = useState(false)
  // Bumped when the prices change: the page reads again at once (OpenCost's answer stays cached).
  const [ratesTick, setRatesTick] = useState(0)
  const queryKey = `${period}/${aggregate}/${refreshTick}/${ratesTick}`

  useEffect(() => {
    const ac = new AbortController()
    const key = `${period}/${aggregate}/${refreshTick}/${ratesTick}`
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/costs?window=${period}&aggregate=${aggregate}`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        setLoaded(res.ok ? { key, report: body, error: null } : { key, report: null, error: body?.error ?? 'unreachable' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ key, report: null, error: 'unreachable' }) })
    return () => ac.abort()
  }, [clusterId, period, aggregate, refreshTick, ratesTick])

  const loading = loaded?.key !== queryKey
  const report = loaded?.report ?? null
  const error = loaded?.error ?? null
  const rows = useMemo(() => filterCostRows(report?.rows ?? [], namespace, aggregate, search), [report, namespace, aggregate, search])
  const shown = rows.slice(page * pageSize, (page + 1) * pageSize)
  // Volume and network columns only when something costs there (none on most on-premises clusters).
  const showPv = rows.some(r => r.pvCost > 0)
  const showNet = rows.some(r => r.networkCost > 0)
  const total = report?.total ?? 0
  const source = report?.pricing.source
  const currency = source === 'proxcenter' ? report?.pricing.currency : undefined
  const amount = (v: number) => (currency ? formatMoney(v, currency, locale) : formatAmount(v, source === 'default', locale))
  const rates = report?.pricing
  const rateArgs = {
    cpu: formatRate(rates?.cpu, locale),
    ram: formatRate(rates?.ram, locale),
    storage: formatRate(rates?.storage, locale),
  }
  const label = (r: CostRow) => (r.special ? t(`special.${r.special}`) : r.name)

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={COSTS_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        {report && <Chip size="small" variant="outlined" label={t('total', { amount: amount(total) })} />}
        {canManage && (
          <Tooltip title={t('rates.button')}>
            <IconButton size="small" aria-label={t('rates.button')} onClick={() => setRatesOpen(true)}>
              <i className="ri-price-tag-3-line" style={{ fontSize: 18 }} />
            </IconButton>
          </Tooltip>
        )}
        {loading && <K8sSpinner size={16} />}
        <Box sx={{ flex: 1 }} />
        <Select
          size="small"
          value={period}
          onChange={e => { setPeriod(e.target.value as CostWindow); setPage(0) }}
          sx={{ minWidth: 140, ...SMALL_SELECT_SX }}
          inputProps={{ 'aria-label': t('window.label') }}
        >
          {COST_WINDOWS.map(w => <MenuItem key={w} value={w}>{t(`window.${w}`)}</MenuItem>)}
        </Select>
        <Select
          size="small"
          value={aggregate}
          onChange={e => { setAggregate(e.target.value as CostAggregate); setPage(0) }}
          sx={{ minWidth: 170, ...SMALL_SELECT_SX }}
          inputProps={{ 'aria-label': t('aggregate.label') }}
        >
          {COST_AGGREGATES.map(a => <MenuItem key={a} value={a}>{t(`aggregate.${a}`)}</MenuItem>)}
        </Select>
        <TextField
          size="small"
          value={search}
          onChange={e => { setSearch(e.target.value); setPage(0) }}
          placeholder={t('search')}
          sx={{ width: 220 }}
          slotProps={{
            input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> },
            htmlInput: { 'aria-label': t('search') },
          }}
        />
      </Box>

      {error && <Alert severity="error">{t(`error.${readErrorKey(error)}`)}</Alert>}
      {report && source === 'default' && <Alert severity="warning">{t('pricing.default')}</Alert>}
      {report && source === 'custom' && (
        <Alert severity="info" icon={<i className="ri-price-tag-3-line" />}>
          {t('pricing.custom', rateArgs)}
          {report.pricing.description ? ` (${report.pricing.description})` : ''}
        </Alert>
      )}
      {report && rows.length === 0 && <Typography sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}

      {report && rows.length > 0 && (
        <>
          <Box sx={{ overflowX: 'auto' }}>
          <Table size="small" sx={{ tableLayout: 'fixed', minWidth: COL.icon + COL.amount * (2 + (showPv ? 1 : 0) + (showNet ? 1 : 0)) + COL.total + COL.share + COL.efficiency + NAME_MIN + (aggregate === 'controller' ? NAMESPACE_MIN : 0), '& td': CELL_SX }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: COL.icon }} />
                <TableCell>{t(`col.${aggregate}`)}</TableCell>
                {aggregate === 'controller' && <TableCell sx={{ width: NAMESPACE_MIN }}>{t('col.namespace')}</TableCell>}
                <TableCell align="right" sx={{ width: COL.amount }}>{t('col.cpu')}</TableCell>
                <TableCell align="right" sx={{ width: COL.amount }}>{t('col.ram')}</TableCell>
                {showPv && <TableCell align="right" sx={{ width: COL.amount }}>{t('col.volumes')}</TableCell>}
                {showNet && <TableCell align="right" sx={{ width: COL.amount }}>{t('col.network')}</TableCell>}
                <TableCell align="right" sx={{ width: COL.total }}>{t('col.total')}</TableCell>
                <TableCell sx={{ width: COL.share }}>{t('col.share')}</TableCell>
                <TableCell align="right" sx={{ width: COL.efficiency }}>{t('col.efficiency')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {shown.map(r => {
                const share = total > 0 ? r.totalCost / total : 0
                return (
                  <TableRow key={`${r.namespace ?? ''}/${r.kind ?? ''}/${r.name}`} hover>
                    <TableCell><RowIcon row={r} aggregate={aggregate} /></TableCell>
                    <TableCell sx={{ fontWeight: r.special ? 400 : 600, color: r.special ? 'text.secondary' : undefined }}>
                      <Tooltip title={r.special ? t(`specialHint.${r.special}`) : [r.kind, r.name].filter(Boolean).join(' ')}><span>{label(r)}</span></Tooltip>
                    </TableCell>
                    {aggregate === 'controller' && <TableCell><Tooltip title={r.namespace ?? ''}><span>{r.namespace ?? ''}</span></Tooltip></TableCell>}
                    <TableCell align="right">{amount(r.cpuCost)}</TableCell>
                    <TableCell align="right">{amount(r.ramCost)}</TableCell>
                    {showPv && <TableCell align="right">{amount(r.pvCost)}</TableCell>}
                    {showNet && <TableCell align="right">{amount(r.networkCost)}</TableCell>}
                    <TableCell align="right" sx={{ fontWeight: 600 }}>{amount(r.totalCost)}</TableCell>
                    <TableCell>
                      <Tooltip title={`${(share * 100).toFixed(1)} %`}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <LinearProgress variant="determinate" value={Math.min(100, share * 100)} sx={{ flex: 1, height: 6, borderRadius: 3 }} />
                          <Typography variant="caption" sx={{ width: 36, textAlign: 'right' }}>{Math.round(share * 100)} %</Typography>
                        </Box>
                      </Tooltip>
                    </TableCell>
                    <TableCell align="right">
                      {r.totalEfficiency === undefined
                        ? <Typography variant="body2" sx={{ color: 'text.disabled' }} component="span">{t('noRequest')}</Typography>
                        : (
                          <Tooltip title={t('efficiencyHint', { cpu: Math.round((r.cpuEfficiency ?? 0) * 100), ram: Math.round((r.ramEfficiency ?? 0) * 100) })}>
                            <Chip size="small" variant="outlined" color={efficiencyColor(r.totalEfficiency)} label={`${Math.round(r.totalEfficiency * 100)} %`} />
                          </Tooltip>
                        )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          </Box>
          <TablePagination
            {...pager}
            sx={{ flexShrink: 0 }}
            component="div"
            count={rows.length}
            page={page}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={pageSize}
            rowsPerPageOptions={PAGE_SIZES}
            onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
          />
          <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>{t('footnote')}</Typography>
        </>
      )}

      {ratesOpen && <CostRatesDialog clusterId={clusterId} onClose={() => setRatesOpen(false)} onSaved={() => setRatesTick(n => n + 1)} />}
    </Box>
  )
}
