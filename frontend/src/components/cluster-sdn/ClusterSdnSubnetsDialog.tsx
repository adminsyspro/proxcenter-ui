'use client'

import { useCallback, useEffect, useState } from 'react'

import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import Divider from '@mui/material/Divider'
import FormControlLabel from '@mui/material/FormControlLabel'
import IconButton from '@mui/material/IconButton'
import Stack from '@mui/material/Stack'
import Switch from '@mui/material/Switch'
import TextField from '@mui/material/TextField'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'
import { useTranslations } from 'next-intl'

import SdnStateChip from './SdnStateChip'
import type { SdnObjectState } from './sdnPending'

export interface SdnSubnetView {
  subnet: string
  cidr: string
  gateway: string | null
  snat: boolean
  dhcpRanges: Array<{ start: string; end: string }>
  dnszoneprefix: string | null
  state: SdnObjectState | null
}

interface Props {
  connId: string
  /** The VNet whose subnets are shown; null closes the dialog. */
  vnet: string | null
  /** False for a VNet ProxCenter manages: the list is read-only. */
  canEdit: boolean
  onClose: () => void
  onChanged: () => void
}

interface FormState {
  subnet: string | null
  cidr: string
  gateway: string
  snat: boolean
  ranges: string
  dnszoneprefix: string
}

const EMPTY: FormState = { subnet: null, cidr: '', gateway: '', snat: false, ranges: '', dnszoneprefix: '' }

function toForm(s: SdnSubnetView): FormState {
  return {
    subnet: s.subnet,
    cidr: s.cidr,
    gateway: s.gateway ?? '',
    snat: s.snat,
    ranges: s.dhcpRanges.map(r => `${r.start}-${r.end}`).join('\n'),
    dnszoneprefix: s.dnszoneprefix ?? '',
  }
}

export default function ClusterSdnSubnetsDialog({ connId, vnet, canEdit, onClose, onChanged }: Props) {
  const t = useTranslations()
  const [subnets, setSubnets] = useState<SdnSubnetView[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<FormState | null>(null)
  const [busy, setBusy] = useState(false)
  const [toDelete, setToDelete] = useState<SdnSubnetView | null>(null)

  const base = vnet ? `/api/v1/connections/${connId}/sdn/vnets/${encodeURIComponent(vnet)}/subnets` : ''

  const load = useCallback(async () => {
    if (!base) return
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(base, { cache: 'no-store' })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
      setSubnets(body.data?.subnets ?? [])
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [base])

  useEffect(() => {
    setForm(null)
    setSubnets([])
    void load()
  }, [load])

  const send = async (method: 'POST' | 'PUT' | 'DELETE', subnet: string | null, body?: unknown) => {
    setBusy(true)
    setError(null)
    try {
      const url = subnet ? `${base}/${encodeURIComponent(subnet)}` : base
      const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      setForm(null)
      await load()
      onChanged()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  const save = () => {
    if (!form) return
    const body = {
      ...(form.subnet ? {} : { cidr: form.cidr.trim() }),
      gateway: form.gateway.trim(),
      snat: form.snat,
      dhcpRanges: form.ranges.split('\n').map(l => l.trim()).filter(Boolean),
      dnszoneprefix: form.dnszoneprefix.trim(),
    }
    void send(form.subnet ? 'PUT' : 'POST', form.subnet, body)
  }

  return (
    <Dialog open={vnet !== null} onClose={() => !busy && onClose()} maxWidth="md" fullWidth>
      <DialogTitle>{t('sdn.subnets.title', { vnet: vnet ?? '' })}</DialogTitle>
      <DialogContent>
        {loading && <CircularProgress size={20} />}
        {!loading && subnets.length === 0 && !form && (
          <Typography color="text.secondary" sx={{ py: 1 }}>{t('sdn.subnets.empty')}</Typography>
        )}
        <Stack divider={<Divider flexItem />}>
          {subnets.map(s => {
            const ranges = s.dhcpRanges.map(r => `${r.start}-${r.end}`).join(', ')
            const details = [
              s.gateway ? t('sdn.subnets.gatewayValue', { gateway: s.gateway }) : null,
              s.snat ? 'SNAT' : null,
              ranges ? t('sdn.subnets.dhcpValue', { ranges }) : null,
              s.dnszoneprefix ? t('sdn.subnets.dnsValue', { prefix: s.dnszoneprefix }) : null,
            ].filter(Boolean).join(' · ')
            return (
              <Box key={s.subnet} sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 1, minWidth: 0 }}>
                <i className="ri-node-tree" style={{ fontSize: 16, opacity: 0.7 }} />
                <Typography variant="body2" sx={{ fontWeight: 500, flexShrink: 0 }}>{s.cidr}</Typography>
                <Typography variant="body2" color="text.secondary" noWrap title={details} sx={{ flex: 1, minWidth: 0 }}>
                  {details || '—'}
                </Typography>
                <SdnStateChip state={s.state} />
                {canEdit && (
                  <>
                    <Tooltip title={t('common.edit')}>
                      <span>
                        <IconButton size="small" disabled={busy || s.state === 'deleted'} onClick={() => setForm(toForm(s))} aria-label={t('common.edit')}>
                          <i className="ri-pencil-line" style={{ fontSize: 16 }} />
                        </IconButton>
                      </span>
                    </Tooltip>
                    <Tooltip title={t('common.delete')}>
                      <span>
                        <IconButton size="small" disabled={busy || s.state === 'deleted'} onClick={() => setToDelete(s)} aria-label={t('common.delete')}>
                          <i className="ri-delete-bin-line" style={{ fontSize: 16 }} />
                        </IconButton>
                      </span>
                    </Tooltip>
                  </>
                )}
              </Box>
            )
          })}
        </Stack>

        {form && (
          <Stack spacing={2} sx={{ mt: 2 }}>
            <Typography variant="subtitle2">{form.subnet ? t('sdn.subnets.editTitle', { cidr: form.cidr }) : t('sdn.subnets.addTitle')}</Typography>
            <Stack direction="row" spacing={2} alignItems="center">
              <TextField
                size="small"
                label={t('sdn.subnets.cidr')}
                value={form.cidr}
                onChange={(e) => setForm({ ...form, cidr: e.target.value })}
                disabled={!!form.subnet}
                placeholder="10.20.0.0/24"
                sx={{ flex: 1 }}
              />
              <TextField
                size="small"
                label={t('sdn.subnets.gateway')}
                value={form.gateway}
                onChange={(e) => setForm({ ...form, gateway: e.target.value, snat: e.target.value.trim() ? form.snat : false })}
                sx={{ flex: 1 }}
              />
              <FormControlLabel
                control={<Switch checked={form.snat} disabled={!form.gateway.trim()} onChange={(e) => setForm({ ...form, snat: e.target.checked })} />}
                label="SNAT"
                sx={{ flexShrink: 0, mr: 0 }}
              />
            </Stack>
            <Stack direction="row" spacing={2}>
              <TextField
                size="small"
                label={t('sdn.subnets.dhcpRanges')}
                value={form.ranges}
                onChange={(e) => setForm({ ...form, ranges: e.target.value })}
                helperText={t('sdn.subnets.dhcpRangesHint')}
                multiline
                minRows={1}
                maxRows={4}
                sx={{ flex: 1 }}
              />
              <TextField
                size="small"
                label={t('sdn.subnets.dnsPrefix')}
                value={form.dnszoneprefix}
                onChange={(e) => setForm({ ...form, dnszoneprefix: e.target.value })}
                sx={{ flex: 1 }}
              />
            </Stack>
            <Stack direction="row" spacing={1} justifyContent="flex-end">
              <Button onClick={() => setForm(null)} disabled={busy}>{t('common.cancel')}</Button>
              <Button variant="contained" onClick={save} disabled={busy || !form.cidr.trim()}>
                {form.subnet ? t('common.save') : t('common.create')}
              </Button>
            </Stack>
          </Stack>
        )}

        {error && <Alert severity="error" sx={{ mt: 2 }}>{error}</Alert>}
        {canEdit && <Alert severity="info" sx={{ mt: 2, py: 0 }}>{t('sdn.subnets.notice')}</Alert>}
      </DialogContent>
      <DialogActions>
        {canEdit && !form && (
          <Button onClick={() => setForm({ ...EMPTY })} startIcon={<i className="ri-add-line" />} disabled={busy}>
            {t('sdn.subnets.add')}
          </Button>
        )}
        <Box sx={{ flex: 1 }} />
        <Button onClick={onClose} disabled={busy}>{t('common.close')}</Button>
      </DialogActions>

      <Dialog open={toDelete !== null} onClose={() => !busy && setToDelete(null)}>
        <DialogTitle>{t('sdn.subnets.deleteTitle')}</DialogTitle>
        <DialogContent>
          <Typography variant="body2">{t('sdn.subnets.deleteConfirm', { cidr: toDelete?.cidr ?? '' })}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setToDelete(null)} disabled={busy}>{t('common.cancel')}</Button>
          <Button
            color="error"
            variant="contained"
            disabled={busy}
            onClick={() => {
              const target = toDelete
              setToDelete(null)
              if (target) void send('DELETE', target.subnet)
            }}
          >
            {t('common.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </Dialog>
  )
}
