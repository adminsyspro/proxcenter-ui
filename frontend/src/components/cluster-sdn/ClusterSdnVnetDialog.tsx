'use client'

import { useEffect, useMemo, useState } from 'react'

import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import FormControlLabel from '@mui/material/FormControlLabel'
import MenuItem from '@mui/material/MenuItem'
import Stack from '@mui/material/Stack'
import Switch from '@mui/material/Switch'
import TextField from '@mui/material/TextField'
import { useTranslations } from 'next-intl'

import { SMALL_SELECT_SX } from '@/components/ceph/cockpit/provisionUi'

import { effectiveSdnObject, sdnObjectState } from './sdnPending'
import type { SdnVNet, SdnZone } from './types'

interface Props {
  connId: string
  open: boolean
  /** The VNet to edit; null to create one. */
  vnet: SdnVNet | null
  /** Every zone of the cluster; the managed ones are not offered. */
  zones: SdnZone[]
  onClose: () => void
  onSaved: () => void
}

/** VLAN id, VNI or nothing, depending on the zone type. */
function tagKind(zoneType: string | undefined): 'vlan' | 'vni' | null {
  if (zoneType === 'vlan' || zoneType === 'qinq') return 'vlan'
  if (zoneType === 'vxlan' || zoneType === 'evpn') return 'vni'
  return null
}

export default function ClusterSdnVnetDialog({ connId, open, vnet, zones, onClose, onSaved }: Props) {
  const t = useTranslations()
  const editing = vnet !== null
  const current = useMemo(() => (vnet ? effectiveSdnObject(vnet) : null), [vnet])
  const openZones = useMemo(
    () => zones.map(z => effectiveSdnObject(z)).filter(z => !z.managedBy && sdnObjectState(z) !== 'deleted'),
    [zones],
  )

  const [id, setId] = useState('')
  const [zone, setZone] = useState('')
  const [alias, setAlias] = useState('')
  const [tag, setTag] = useState('')
  const [vlanaware, setVlanaware] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setId(current ? String(current.vnet ?? '') : '')
    setZone(current ? String(current.zone ?? '') : openZones[0]?.zone ?? '')
    setAlias(typeof current?.alias === 'string' ? current.alias : '')
    setTag(current?.tag != null ? String(current.tag) : '')
    setVlanaware(Boolean(Number(current?.vlanaware ?? 0)))
    setError(null)
  }, [open, current, openZones])

  const zoneType = zones.map(z => effectiveSdnObject(z)).find(z => z.zone === zone)?.type
  const kind = tagKind(zoneType)

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const body = {
        ...(editing ? {} : { vnet: id.trim(), zone }),
        alias: alias.trim(),
        tag: kind ? tag.trim() : undefined,
        vlanaware: zoneType === 'evpn' ? false : vlanaware,
      }
      const url = editing
        ? `/api/v1/connections/${connId}/sdn/vnets/${encodeURIComponent(String(vnet?.vnet))}`
        : `/api/v1/connections/${connId}/sdn/vnets`
      const res = await fetch(url, {
        method: editing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      onSaved()
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onClose={() => !saving && onClose()} maxWidth="sm" fullWidth>
      <DialogTitle>{editing ? t('sdn.vnets.dialog.editTitle', { vnet: String(vnet?.vnet) }) : t('sdn.vnets.dialog.createTitle')}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1.5 }}>
          <Stack direction="row" spacing={2}>
            <TextField
              size="small"
              label={t('sdn.vnets.dialog.id')}
              value={id}
              onChange={(e) => setId(e.target.value.toLowerCase())}
              disabled={editing}
              helperText={editing ? undefined : t('sdn.zones.dialog.idHint')}
              slotProps={{ htmlInput: { maxLength: 8 } }}
              sx={{ flex: 1 }}
            />
            <TextField
              size="small"
              select
              label={t('sdn.vnets.dialog.zone')}
              value={zone}
              onChange={(e) => setZone(e.target.value)}
              disabled={editing}
              sx={{ flex: 1, ...SMALL_SELECT_SX }}
            >
              {editing && <MenuItem value={zone}>{zone}</MenuItem>}
              {!editing && openZones.map(z => (
                <MenuItem key={z.zone} value={z.zone}>{z.zone} ({String(z.type)})</MenuItem>
              ))}
            </TextField>
          </Stack>

          <Stack direction="row" spacing={2}>
            <TextField
              size="small"
              label={t('sdn.vnets.dialog.alias')}
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
              slotProps={{ htmlInput: { maxLength: 256 } }}
              sx={{ flex: 1 }}
            />
            {kind && (
              <TextField
                size="small"
                label={kind === 'vlan' ? t('sdn.vnets.dialog.vlanId') : t('sdn.vnets.dialog.vni')}
                value={tag}
                onChange={(e) => setTag(e.target.value.replace(/\D/g, ''))}
                sx={{ flex: 1 }}
              />
            )}
          </Stack>

          {zoneType !== 'evpn' && (
            <FormControlLabel
              control={<Switch checked={vlanaware} onChange={(e) => setVlanaware(e.target.checked)} />}
              label={t('sdn.vnets.dialog.vlanAware')}
            />
          )}

          {!editing && openZones.length === 0 && <Alert severity="info">{t('sdn.vnets.dialog.noZone')}</Alert>}
          <Alert severity="info" sx={{ py: 0 }}>{t('sdn.zones.dialog.stagedNotice')}</Alert>
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>{t('common.cancel')}</Button>
        <Button
          variant="contained"
          onClick={() => void save()}
          disabled={saving || (!editing && (!id.trim() || !zone))}
          startIcon={saving ? <CircularProgress size={14} color="inherit" /> : undefined}
        >
          {editing ? t('common.save') : t('common.create')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
