'use client'

// vDC settings: interfaces of vDC guests plugged into every VLAN of a bridge.
// Mount it to read them, never in the background: it reads the config of each guest.

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Alert,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TablePagination,
  TableRow,
  Typography,
} from '@mui/material'

import type { OpenNic } from '@/lib/vdc/openNics'

const URL = '/api/v1/admin/vdcs/open-nics'
const keyOf = (n: OpenNic) => `${n.connectionId}/${n.vmid}/${n.nic}`

interface Scan {
  nics: OpenNic[]
  unread: string[]
}

async function call<T>(init?: RequestInit): Promise<T> {
  const res = await fetch(URL, { cache: 'no-store', ...init })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
  return json.data
}

export default function VdcOpenNicsDialog({ onClose }: Readonly<{ onClose: () => void }>) {
  const t = useTranslations('vdc.openNics')
  const tc = useTranslations('common')

  const [scan, setScan] = useState<Scan | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [result, setResult] = useState<{ limited: number; failed: string[] } | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [page, setPage] = useState(0)
  const [rowsPerPage, setRowsPerPage] = useState(10)

  const load = useCallback(async () => {
    try {
      const read = await call<Scan>()
      setScan(read)
      setSelected(new Set(read.nics.filter(n => n.fixable).map(keyOf)))
    } catch (e: any) {
      setError(e?.message || String(e))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const limit = async () => {
    setSaving(true)
    setError('')
    try {
      const nics = scan!.nics.filter(n => selected.has(keyOf(n))).map(({ connectionId, vmid, nic }) => ({ connectionId, vmid, nic }))
      setResult(await call({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nics }) }))
      setScan(null)
      setPage(0)
      await load()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const toggle = (key: string) => setSelected(prev => {
    const next = new Set(prev)
    if (!next.delete(key)) next.add(key)
    return next
  })

  const nics = scan?.nics ?? []
  const fixable = nics.filter(n => n.fixable)

  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{t('title')}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>{t('hint')}</Typography>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        {!!result?.limited && <Alert severity="success" sx={{ mb: 2 }}>{t('limited', { count: result.limited })}</Alert>}
        {!!result?.failed.length && <Alert severity="warning" sx={{ mb: 2 }}>{t('failed', { names: result.failed.join(', ') })}</Alert>}
        {!!scan?.unread.length && <Alert severity="warning" sx={{ mb: 2 }}>{t('unread', { names: scan.unread.join(', ') })}</Alert>}

        {!scan && !error && (
          <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', py: 6 }}>
            <CircularProgress size={28} />
          </Box>
        )}

        {scan && nics.length === 0 && (
          <Typography variant="body2" sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('none')}</Typography>
        )}

        {nics.length > 0 && (
          <>
            <Table size="small" sx={{ '& td, & th': { height: 36, py: 0 } }}>
              <TableHead>
                <TableRow>
                  <TableCell padding="checkbox">
                    <Checkbox
                      size="small"
                      checked={fixable.length > 0 && selected.size === fixable.length}
                      indeterminate={selected.size > 0 && selected.size < fixable.length}
                      disabled={fixable.length === 0 || saving}
                      onChange={() => setSelected(new Set(selected.size === fixable.length ? [] : fixable.map(keyOf)))}
                      slotProps={{ input: { 'aria-label': t('selectAll') } }}
                    />
                  </TableCell>
                  <TableCell>{t('colGuest')}</TableCell>
                  <TableCell>{t('colVdc')}</TableCell>
                  <TableCell>{t('colTenant')}</TableCell>
                  <TableCell>{t('colNic')}</TableCell>
                  <TableCell>{t('colBridge')}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {nics.slice(page * rowsPerPage, (page + 1) * rowsPerPage).map(n => {
                  const guest = `${n.guestName || n.guestType} (${n.vmid})`
                  return (
                    <TableRow key={keyOf(n)} hover>
                      <TableCell padding="checkbox">
                        <Checkbox
                          size="small"
                          checked={selected.has(keyOf(n))}
                          disabled={!n.fixable || saving}
                          onChange={() => toggle(keyOf(n))}
                          slotProps={{ input: { 'aria-label': `${guest} ${n.nic}` } }}
                        />
                      </TableCell>
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <Box component="i" className={n.guestType === 'lxc' ? 'ri-instance-line' : 'ri-computer-line'} sx={{ fontSize: 16, color: 'text.secondary' }} />
                          <Typography variant="body2" noWrap>{guest}</Typography>
                        </Box>
                      </TableCell>
                      <TableCell><Typography variant="body2" noWrap>{n.vdcName}</Typography></TableCell>
                      <TableCell><Typography variant="body2" noWrap>{n.tenantName}</Typography></TableCell>
                      <TableCell><Typography variant="body2" noWrap>{n.nic}</Typography></TableCell>
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <Typography variant="body2" noWrap>{n.bridge}</Typography>
                          {!n.fixable && <Typography variant="caption" noWrap sx={{ color: 'warning.main' }}>{t(n.restart ? 'restart' : 'notVlanAware')}</Typography>}
                        </Box>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <TablePagination
              component="div"
              count={nics.length}
              page={page}
              onPageChange={(_e, p) => setPage(p)}
              rowsPerPage={rowsPerPage}
              onRowsPerPageChange={e => {
                setRowsPerPage(Number(e.target.value))
                setPage(0)
              }}
              rowsPerPageOptions={[10, 20, 50]}
              labelRowsPerPage={tc('rowsPerPage')}
            />
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{tc('close')}</Button>
        <Button
          variant="contained"
          disabled={!scan || selected.size === 0 || saving}
          startIcon={saving ? <CircularProgress size={16} color="inherit" /> : undefined}
          onClick={limit}
        >
          {t('limit', { count: selected.size })}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
