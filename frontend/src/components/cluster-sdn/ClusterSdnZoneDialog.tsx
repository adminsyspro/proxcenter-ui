'use client'

import { useEffect, useMemo, useState } from 'react'

import Alert from '@mui/material/Alert'
import Autocomplete from '@mui/material/Autocomplete'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogTitle from '@mui/material/DialogTitle'
import FormControlLabel from '@mui/material/FormControlLabel'
import InputAdornment from '@mui/material/InputAdornment'
import MenuItem from '@mui/material/MenuItem'
import Stack from '@mui/material/Stack'
import Switch from '@mui/material/Switch'
import TextField from '@mui/material/TextField'
import Tooltip from '@mui/material/Tooltip'
import { useTranslations } from 'next-intl'

import { SMALL_SELECT_SX } from '@/components/ceph/cockpit/provisionUi'

import { effectiveSdnObject } from './sdnPending'
import type { SdnZone } from './types'

export type EditableZoneType = 'simple' | 'vlan' | 'vxlan'

interface ZoneOptions {
  nodes: Array<{ node: string; ip: string | null; online: boolean }>
  bridges: Array<{ iface: string; nodes: string[]; vlanAware: boolean }>
}

interface Props {
  connId: string
  open: boolean
  /** The zone to edit; null to create one. */
  zone: SdnZone | null
  ipamBackends: string[]
  onClose: () => void
  onSaved: (zone: string) => void
}

function splitList(v: unknown): string[] {
  return typeof v === 'string' ? v.split(/[\s,;]+/).filter(Boolean) : []
}

export default function ClusterSdnZoneDialog({ connId, open, zone, ipamBackends, onClose, onSaved }: Props) {
  const t = useTranslations()
  const editing = zone !== null
  const current = useMemo(() => (zone ? effectiveSdnObject(zone) : null), [zone])

  const [id, setId] = useState('')
  const [type, setType] = useState<EditableZoneType>('simple')
  const [nodes, setNodes] = useState<string[]>([])
  const [mtu, setMtu] = useState('')
  const [ipam, setIpam] = useState('')
  const [dhcp, setDhcp] = useState(false)
  const [bridge, setBridge] = useState('')
  const [peers, setPeers] = useState('')
  const [options, setOptions] = useState<ZoneOptions | null>(null)
  const [optionsError, setOptionsError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Reset the form each time the dialog opens.
  useEffect(() => {
    if (!open) return
    setId(current ? String(current.zone ?? '') : '')
    setType(current && ['simple', 'vlan', 'vxlan'].includes(String(current.type)) ? current.type as EditableZoneType : 'simple')
    setNodes(splitList(current?.nodes))
    setMtu(current?.mtu != null ? String(current.mtu) : '')
    setIpam(typeof current?.ipam === 'string' ? current.ipam : '')
    setDhcp(current?.dhcp === 'dnsmasq')
    setBridge(typeof current?.bridge === 'string' ? current.bridge : '')
    setPeers(splitList(current?.peers).join(', '))
    setError(null)
  }, [open, current])

  // Nodes and bridges, read once per opening (one non-protected call per node).
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setOptions(null)
    setOptionsError(null)
    fetch(`/api/v1/connections/${connId}/sdn/zone-options`, { cache: 'no-store' })
      .then(async (res) => {
        const body = await res.json()
        if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
        if (!cancelled) setOptions(body.data)
      })
      .catch((e: any) => {
        if (!cancelled) setOptionsError(e?.message || String(e))
      })
    return () => {
      cancelled = true
    }
  }, [open, connId])

  const nodeNames = options?.nodes.map(n => n.node) ?? []
  const nodeIps = (options?.nodes ?? [])
    .filter(n => n.ip && (nodes.length === 0 || nodes.includes(n.node)))
    .map(n => n.ip as string)
  const selectedBridge = options?.bridges.find(b => b.iface === bridge)

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const body = {
        ...(editing ? {} : { zone: id.trim(), type }),
        nodes,
        mtu: mtu.trim(),
        ipam,
        dhcp: type === 'simple' ? dhcp : undefined,
        bridge: type === 'vlan' ? bridge : undefined,
        peers: type === 'vxlan' ? peers : undefined,
      }
      const url = editing
        ? `/api/v1/connections/${connId}/sdn/zones/${encodeURIComponent(String(zone?.zone))}`
        : `/api/v1/connections/${connId}/sdn/zones`
      const res = await fetch(url, {
        method: editing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      onSaved(editing ? String(zone?.zone) : id.trim())
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setSaving(false)
    }
  }

  const ipamChoices = [...new Set(['pve', ...ipamBackends])]

  return (
    <Dialog open={open} onClose={() => !saving && onClose()} maxWidth="sm" fullWidth>
      <DialogTitle>{editing ? t('sdn.zones.dialog.editTitle', { zone: String(zone?.zone) }) : t('sdn.zones.dialog.createTitle')}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1.5 }}>
          <Stack direction="row" spacing={2}>
            <TextField
              size="small"
              label={t('sdn.zones.dialog.id')}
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
              label={t('sdn.zones.dialog.type')}
              value={type}
              onChange={(e) => setType(e.target.value as EditableZoneType)}
              disabled={editing}
              sx={{ flex: 1, ...SMALL_SELECT_SX }}
            >
              <MenuItem value="simple">Simple</MenuItem>
              <MenuItem value="vlan">VLAN</MenuItem>
              <MenuItem value="vxlan">VXLAN</MenuItem>
            </TextField>
          </Stack>

          <Autocomplete
            multiple
            size="small"
            options={nodeNames}
            value={nodes}
            onChange={(_e, v) => setNodes(v)}
            loading={!options && !optionsError}
            renderInput={(params) => (
              <TextField {...params} label={t('sdn.zones.dialog.nodes')} helperText={nodes.length === 0 ? t('sdn.zones.dialog.nodesHint') : undefined} />
            )}
          />

          <Stack direction="row" spacing={2}>
            <TextField
              size="small"
              label={t('sdn.zones.dialog.mtu')}
              value={mtu}
              onChange={(e) => setMtu(e.target.value.replace(/\D/g, ''))}
              placeholder={t('sdn.zones.dialog.mtuDefault')}
              sx={{ flex: 1 }}
            />
            <TextField
              size="small"
              select
              label={t('sdn.zones.dialog.ipam')}
              value={ipam}
              onChange={(e) => {
                setIpam(e.target.value)
                if (!e.target.value) setDhcp(false)
              }}
              sx={{ flex: 1, ...SMALL_SELECT_SX }}
            >
              <MenuItem value="">{t('sdn.zones.dialog.ipamNone')}</MenuItem>
              {ipamChoices.map(i => <MenuItem key={i} value={i}>{i}</MenuItem>)}
            </TextField>
          </Stack>

          {type === 'simple' && (
            <Tooltip title={ipam ? '' : t('sdn.zones.dialog.dhcpNeedsIpam')} placement="top-start">
              <FormControlLabel
                control={<Switch checked={dhcp} disabled={!ipam} onChange={(e) => setDhcp(e.target.checked)} />}
                label={t('sdn.zones.dialog.dhcp')}
              />
            </Tooltip>
          )}

          {type === 'vlan' && (
            <TextField
              size="small"
              select
              label={t('sdn.zones.dialog.bridge')}
              value={bridge}
              onChange={(e) => setBridge(e.target.value)}
              helperText={selectedBridge && !selectedBridge.vlanAware ? t('sdn.zones.dialog.bridgeNotVlanAware') : undefined}
              sx={SMALL_SELECT_SX}
            >
              {bridge && !options?.bridges.some(b => b.iface === bridge) && <MenuItem value={bridge}>{bridge}</MenuItem>}
              {(options?.bridges ?? []).map(b => (
                <MenuItem key={b.iface} value={b.iface}>
                  <Box component="span" sx={{ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }}>
                    <span>{b.iface}</span>
                    <Box component="span" sx={{ color: 'text.secondary', fontSize: '0.8125rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {b.vlanAware ? t('sdn.zones.dialog.vlanAware') : t('sdn.zones.dialog.notVlanAware')} · {b.nodes.join(', ')}
                    </Box>
                  </Box>
                </MenuItem>
              ))}
            </TextField>
          )}

          {type === 'vxlan' && (
            <TextField
              size="small"
              label={t('sdn.zones.dialog.peers')}
              value={peers}
              onChange={(e) => setPeers(e.target.value)}
              helperText={t('sdn.zones.dialog.peersHint')}
              slotProps={{
                input: {
                  endAdornment: (
                    <InputAdornment position="end">
                      <Button size="small" disabled={nodeIps.length === 0} onClick={() => setPeers(nodeIps.join(', '))}>
                        {t('sdn.zones.dialog.peersFromNodes')}
                      </Button>
                    </InputAdornment>
                  ),
                },
              }}
            />
          )}

          {optionsError && <Alert severity="warning">{t('sdn.zones.dialog.optionsFailed', { error: optionsError })}</Alert>}
          <Alert severity="info" sx={{ py: 0 }}>{t('sdn.zones.dialog.stagedNotice')}</Alert>
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>{t('common.cancel')}</Button>
        <Button
          variant="contained"
          onClick={() => void save()}
          disabled={saving || (!editing && !id.trim())}
          startIcon={saving ? <CircularProgress size={14} color="inherit" /> : undefined}
        >
          {editing ? t('common.save') : t('common.create')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
