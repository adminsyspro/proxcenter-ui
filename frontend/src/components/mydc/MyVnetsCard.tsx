'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import {
  Box, Chip, LinearProgress, Paper, Skeleton, Stack, Table, TableBody, TableCell, TableHead, TablePagination,
  TableRow, Typography,
} from '@mui/material'

import { pageOf } from '@/lib/paging'

import MyCardHeader from './MyCardHeader'
import { OneLine } from './myGpuShared'

interface VnetRow {
  id: string
  displayName: string
  type: 'vxlan' | 'vlan'
  tag: number
  subnet: { cidr: string; gateway: string } | null
  ipamUsage?: { used: number; usable: number }
}

const PAGE_SIZE = 5
const HEAD_SX = { fontWeight: 700, fontSize: 11, whiteSpace: 'nowrap' } as const
const CELL_SX = { py: 0.75, whiteSpace: 'nowrap' } as const

/** Share of the subnet's addresses in use, null when the network has no IPAM. */
export function addressFill(v: Pick<VnetRow, 'subnet' | 'ipamUsage'>): number | null {
  if (!v.subnet || !v.ipamUsage || !(v.ipamUsage.usable > 0)) return null

  return Math.min(100, Math.round((v.ipamUsage.used / v.ipamUsage.usable) * 100))
}

/**
 * The networks of the vDC and how full their subnets are, from ProxCenter's
 * own records (no Proxmox request). Renders nothing for a member who may not
 * see the networks.
 */
export default function MyVnetsCard({ vdcId }: { vdcId: string }) {
  const t = useTranslations('myVdc.insights')
  const [vnets, setVnets] = useState<VnetRow[] | null>(null)
  const [hidden, setHidden] = useState(false)
  const [page, setPage] = useState(0)

  useEffect(() => {
    let cancelled = false

    fetch(`/api/v1/vdcs/${encodeURIComponent(vdcId)}/vnets`, { cache: 'no-store' })
      .then(async res => {
        const json = await res.json().catch(() => ({}))

        if (cancelled) return
        if (!res.ok) {
          setHidden(true)

          return
        }
        setVnets(Array.isArray(json?.data) ? json.data : [])
      })
      .catch(() => {
        if (!cancelled) setHidden(true)
      })

    return () => {
      cancelled = true
    }
  }, [vdcId])

  if (hidden) return null
  const { rows, page: current } = pageOf(vnets ?? [], page, PAGE_SIZE)
  let body: ReactNode

  if (vnets == null) {
    body = (
      <Stack spacing={0.75}>
        {Array.from({ length: 2 }, (_, i) => <Skeleton key={i} variant="rectangular" height={28} sx={{ borderRadius: 1 }} />)}
      </Stack>
    )
  } else if (vnets.length === 0) {
    body = <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('vnetsEmpty')}</Typography>
  } else {
    body = (
      <>
        <Box sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={HEAD_SX}>{t('col.name')}</TableCell>
                <TableCell sx={HEAD_SX}>{t('col.segment')}</TableCell>
                <TableCell sx={HEAD_SX}>{t('col.subnet')}</TableCell>
                <TableCell sx={HEAD_SX}>{t('col.gateway')}</TableCell>
                <TableCell sx={{ ...HEAD_SX, width: 260 }}>{t('col.addresses')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(v => {
                const fill = addressFill(v)

                return (
                  <TableRow key={v.id} hover>
                    <TableCell sx={{ py: 0.75, maxWidth: 240 }}><OneLine>{v.displayName}</OneLine></TableCell>
                    <TableCell sx={CELL_SX}>{`${v.type === 'vlan' ? 'VLAN' : 'VXLAN'} ${v.tag}`}</TableCell>
                    <TableCell sx={CELL_SX}>{v.subnet?.cidr ?? '–'}</TableCell>
                    <TableCell sx={CELL_SX}>{v.subnet?.gateway ?? '–'}</TableCell>
                    <TableCell sx={CELL_SX}>
                      {fill == null ? (
                        <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('l2Only')}</Typography>
                      ) : (
                        <Stack direction="row" sx={{ alignItems: 'center' }} spacing={1}>
                          <LinearProgress
                            variant="determinate"
                            value={fill}
                            color={fill >= 90 ? 'error' : 'primary'}
                            sx={{ flex: 1, height: 6, borderRadius: 1 }}
                          />
                          <Typography variant="caption" sx={{ color: 'text.secondary', minWidth: 64, textAlign: 'right' }}>
                            {t('addressesUsed', { used: v.ipamUsage?.used ?? 0, usable: v.ipamUsage?.usable ?? 0 })}
                          </Typography>
                        </Stack>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </Box>
        {vnets.length > PAGE_SIZE && (
          <TablePagination
            component="div"
            count={vnets.length}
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
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="vdc-vnets">
      <MyCardHeader
        icon="ri-git-branch-line"
        title={t('vnetsTitle')}
        summary={vnets ? <Chip size="small" variant="outlined" label={t('vnetsCount', { count: vnets.length })} sx={{ height: 22 }} /> : undefined}
      />
      {body}
    </Paper>
  )
}
