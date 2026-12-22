'use client'

import { useMemo, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import {
  Box, Chip, Paper, Skeleton, Stack, Table, TableBody, TableCell, TableHead, TablePagination, TableRow,
  TableSortLabel, Tooltip, Typography,
} from '@mui/material'

import { StatusIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'
import { pageOf } from '@/lib/paging'

import MyCardHeader from './MyCardHeader'
import { OneLine } from './myGpuShared'
import {
  CPU_OVERSIZED_PCT, RAM_OVERSIZED_PCT, fmtPct, fmtRate, fmtVolume, type VmInsight,
} from './myVmsInsights'

export type InsightKind = 'compute' | 'network' | 'storage'

interface Props {
  kind: InsightKind
  insights: VmInsight[]
  loading: boolean
  /** The period of the charts above, as their selector shows it. */
  periodLabel: string
  /** Hour or day: too short to judge the sizing of a guest. */
  shortPeriod: boolean
}

interface Column {
  id: string
  label: string
  /** Sort key; the name column sorts as text, the rest as numbers. */
  sortValue: (v: VmInsight) => number | string | null
  render: (v: VmInsight) => ReactNode
}

/** First page = the top 5 of the sorted column. */
const PAGE_SIZE = 5
const HEAD_SX = { fontWeight: 700, fontSize: 11, whiteSpace: 'nowrap' } as const
const CELL_SX = { py: 0.75, whiteSpace: 'nowrap' } as const
const CHIP_SX = { height: 22 } as const

const DEFAULT_SORT: Record<InsightKind, string> = { compute: 'cpuPeak', network: 'netTotal', storage: 'disk' }
const TITLES: Record<InsightKind, { icon: string; key: string }> = {
  compute: { icon: 'ri-cpu-line', key: 'computeTitle' },
  network: { icon: 'ri-arrow-up-down-line', key: 'networkTitle' },
  storage: { icon: 'ri-hard-drive-2-line', key: 'storageTitle' },
}

/**
 * The guests of the vDC in one sortable table per tab: what each one is
 * given and what it used over the period of the charts. Read from the data
 * the charts already hold.
 */
export default function MyVmsInsightTable({ kind, insights, loading, periodLabel, shortPeriod }: Props) {
  const t = useTranslations('myVdc.insights')
  const [sortBy, setSortBy] = useState(DEFAULT_SORT[kind])
  const [desc, setDesc] = useState(true)
  const [page, setPage] = useState(0)

  const columns = useMemo<Column[]>(() => {
    const name: Column = {
      id: 'name',
      label: t('col.vm'),
      sortValue: v => v.name.toLowerCase(),
      render: v => (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0 }}>
          <StatusIcon type="vm" status={v.running ? 'running' : 'stopped'} size={16} />
          <OneLine>{v.name}</OneLine>
        </Stack>
      ),
    }

    if (kind === 'compute') {
      return [
        name,
        { id: 'vcpus', label: t('col.vcpus'), sortValue: v => v.vcpus, render: v => v.vcpus ?? '–' },
        { id: 'cpuAvg', label: t('col.cpuAvg'), sortValue: v => v.cpuAvg, render: v => fmtPct(v.cpuAvg) },
        { id: 'cpuPeak', label: t('col.cpuPeak'), sortValue: v => v.cpuPeak, render: v => fmtPct(v.cpuPeak) },
        { id: 'ram', label: t('col.ram'), sortValue: v => v.ramBytes, render: v => fmtVolume(v.ramBytes) },
        { id: 'ramAvg', label: t('col.ramAvg'), sortValue: v => v.ramAvg, render: v => fmtPct(v.ramAvg) },
        { id: 'ramPeak', label: t('col.ramPeak'), sortValue: v => v.ramPeak, render: v => fmtPct(v.ramPeak) },
        {
          id: 'advice',
          label: t('col.advice'),
          sortValue: v => (v.cpuOversized ? 1 : 0) + (v.ramOversized ? 1 : 0),
          render: v => <SizingCell v={v} />,
        },
      ]
    }
    if (kind === 'network') {
      return [
        name,
        { id: 'netIn', label: t('col.netIn'), sortValue: v => v.netIn, render: v => fmtVolume(v.netIn) },
        { id: 'netOut', label: t('col.netOut'), sortValue: v => v.netOut, render: v => fmtVolume(v.netOut) },
        { id: 'netTotal', label: t('col.netTotal'), sortValue: v => v.netIn + v.netOut, render: v => fmtVolume(v.netIn + v.netOut) },
        { id: 'netPeak', label: t('col.netPeak'), sortValue: v => v.netPeak, render: v => fmtRate(v.netPeak) },
      ]
    }

    return [
      name,
      { id: 'disk', label: t('col.disk'), sortValue: v => v.diskBytes, render: v => fmtVolume(v.diskBytes) },
      { id: 'read', label: t('col.read'), sortValue: v => v.read, render: v => fmtVolume(v.read) },
      { id: 'write', label: t('col.write'), sortValue: v => v.write, render: v => fmtVolume(v.write) },
      { id: 'ioPeak', label: t('col.ioPeak'), sortValue: v => v.ioPeak, render: v => fmtRate(v.ioPeak) },
    ]
  }, [kind, t])

  const sorted = useMemo(() => {
    const col = columns.find(c => c.id === sortBy) ?? columns[0]

    return [...insights].sort((a, b) => {
      const x = col.sortValue(a)
      const y = col.sortValue(b)

      // A guest without the figure goes last, whatever the direction.
      if (x == null && y == null) return 0
      if (x == null) return 1
      if (y == null) return -1
      const cmp = typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y)

      return (desc ? -cmp : cmp) || a.name.localeCompare(b.name)
    })
  }, [insights, columns, sortBy, desc])

  const { rows, page: current } = pageOf(sorted, page, PAGE_SIZE)

  const onSort = (id: string) => {
    if (id === sortBy) setDesc(d => !d)
    else {
      setSortBy(id)
      setDesc(id !== 'name')
    }
    setPage(0)
  }

  const summary = summaryChips(kind, insights, t)
  const title = TITLES[kind]
  const direction = desc ? 'desc' : 'asc'
  let body: ReactNode

  if (loading) {
    body = (
      <Stack spacing={0.75}>
        {Array.from({ length: 3 }, (_, i) => <Skeleton key={i} variant="rectangular" height={28} sx={{ borderRadius: 1 }} />)}
      </Stack>
    )
  } else if (insights.length === 0) {
    body = <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>
  } else {
    body = (
      <>
        <Box sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                {columns.map((c, i) => (
                  <TableCell key={c.id} align={i === 0 ? 'left' : 'right'} sx={HEAD_SX} sortDirection={sortBy === c.id ? direction : false}>
                    <TableSortLabel active={sortBy === c.id} direction={sortBy === c.id ? direction : 'desc'} onClick={() => onSort(c.id)}>
                      {c.label}
                    </TableSortLabel>
                  </TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(v => (
                <TableRow key={v.key} hover>
                  {columns.map((c, i) => (
                    <TableCell key={c.id} align={i === 0 ? 'left' : 'right'} sx={i === 0 ? { py: 0.75, maxWidth: 260 } : CELL_SX}>
                      {c.render(v)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
        {sorted.length > PAGE_SIZE && (
          <TablePagination
            component="div"
            count={sorted.length}
            page={current}
            onPageChange={(_, p) => setPage(p)}
            rowsPerPage={PAGE_SIZE}
            rowsPerPageOptions={[PAGE_SIZE]}
            labelDisplayedRows={({ from, to, count }) => t('displayedRows', { from, to, count })}
            sx={{ '& .MuiTablePagination-toolbar': { minHeight: 40 } }}
          />
        )}
      </>
    )
  }

  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid={`vm-insights-${kind}`}>
      <MyCardHeader icon={title.icon} title={t(title.key)} summary={loading ? undefined : summary} />
      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: -1, mb: 1 }}>
        {t('period', { period: periodLabel })}
        {kind === 'compute' && shortPeriod ? ` · ${t('sizingHint')}` : ''}
      </Typography>
      {body}
    </Paper>
  )
}

/** Sized right, or which of vCPU and RAM could be given back. */
function SizingCell({ v }: { v: VmInsight }) {
  const t = useTranslations('myVdc.insights')

  if (!v.running) return <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('stopped')}</Typography>
  if (!v.cpuOversized && !v.ramOversized) return <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('sized')}</Typography>

  return (
    <Stack direction="row" spacing={0.5} sx={{ justifyContent: 'flex-end' }}>
      {v.cpuOversized && (
        <Tooltip title={t('oversizedCpuHint', { peak: fmtPct(v.cpuPeak), vcpus: v.vcpus ?? 0, limit: CPU_OVERSIZED_PCT })}>
          <Chip size="small" variant="outlined" color="warning" label={t('oversizedCpu')} sx={CHIP_SX} />
        </Tooltip>
      )}
      {v.ramOversized && (
        <Tooltip title={t('oversizedRamHint', { peak: fmtPct(v.ramPeak), ram: fmtVolume(v.ramBytes), limit: RAM_OVERSIZED_PCT })}>
          <Chip size="small" variant="outlined" color="warning" label={t('oversizedRam')} sx={CHIP_SX} />
        </Tooltip>
      )}
    </Stack>
  )
}

/** The gist of the card, on the right of its title. */
function summaryChips(kind: InsightKind, insights: VmInsight[], t: ReturnType<typeof useTranslations>): ReactNode {
  if (insights.length === 0) return undefined
  if (kind === 'compute') {
    const count = insights.filter(v => v.cpuOversized || v.ramOversized).length

    return (
      <Chip
        size="small"
        variant="outlined"
        color={count > 0 ? 'warning' : 'default'}
        label={t('oversizedCount', { count })}
        sx={CHIP_SX}
      />
    )
  }
  if (kind === 'network') {
    const netIn = insights.reduce((a, v) => a + v.netIn, 0)
    const netOut = insights.reduce((a, v) => a + v.netOut, 0)

    return (
      <>
        <Chip size="small" variant="outlined" icon={<i className="ri-arrow-down-line" />} label={t('received', { value: fmtVolume(netIn) })} sx={CHIP_SX} />
        <Chip size="small" variant="outlined" icon={<i className="ri-arrow-up-line" />} label={t('sent', { value: fmtVolume(netOut) })} sx={CHIP_SX} />
      </>
    )
  }
  const disk = insights.reduce((a, v) => a + (v.diskBytes ?? 0), 0)
  const read = insights.reduce((a, v) => a + v.read, 0)
  const write = insights.reduce((a, v) => a + v.write, 0)

  return (
    <>
      <Chip size="small" variant="outlined" label={t('allocated', { value: fmtVolume(disk) })} sx={CHIP_SX} />
      <Chip size="small" variant="outlined" label={t('readWrite', { read: fmtVolume(read), write: fmtVolume(write) })} sx={CHIP_SX} />
    </>
  )
}
