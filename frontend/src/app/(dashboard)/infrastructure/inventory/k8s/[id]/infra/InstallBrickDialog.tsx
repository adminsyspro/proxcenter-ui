'use client'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { storageClassName, type BrickId } from '@/lib/k8s/infra/bricks'
import { multiSelectValue } from '@/lib/k8s/infra/selectValue'
import { CommandsBlock } from '@/components/k8s/CommandsBlock'

interface StorageRow { storage: string; shared?: boolean; enabled?: boolean; content?: string[] }

const KNOWN_ERRORS = new Set([
  'connection_manage_required', 'pve_error', 'invalid_storage', 'vdc_tenant', 'present_foreign', 'namespace_in_project', 'nodes_unlinked', 'no_nodes', 'several_connections', 'no_storages', 'pve_rights', 'servicelb', 'other_lb',
  'invalid_range', 'range_conflict', 'outside_vdc', 'unreachable', 'orchestrator_unavailable', 'release_busy', 'helm_busy', 'invalid_request',
])

const errorKey = (code: string) => (KNOWN_ERRORS.has(code) ? code : 'generic')

type Failure = { error: string; missing?: string[]; nodes?: string[]; lb?: string; address?: string; commands?: string[]; pveError?: string; storages?: string[]; partial?: string[] }

/**
 * Installs one brick from the Infrastructure card. The CSI driver: storages
 * that hold VM disks, the default class, and a token made by hand when the
 * connection's account may not make the Proxmox identity. MetalLB: the range
 * and the node subnet it must stay in.
 */
export function InstallBrickDialog({ open, brick, clusterId, connectionId, defaultClass, subnetHint, onClose, onDone, initialStorages = [], initialGateway = '' }: {
  open: boolean
  brick: BrickId
  clusterId: string
  connectionId: string | null
  defaultClass: string | null
  subnetHint: string | null
  onClose: () => void
  onDone: () => void
  initialStorages?: string[]
  /** The gateway known from the deployment or a previous install. */
  initialGateway?: string
}) {
  const t = useTranslations('kubernetes.infra')
  const [rows, setRows] = useState<StorageRow[]>([])
  const [storages, setStorages] = useState<string[]>(initialStorages)
  const [def, setDef] = useState('')
  const [makeDefault, setMakeDefault] = useState(false)
  const [pasted, setPasted] = useState(false)
  const [tokenId, setTokenId] = useState('')
  const [secret, setSecret] = useState('')
  const [range, setRange] = useState('')
  const [cidr, setCidr] = useState(subnetHint ?? '')
  const [gateway, setGateway] = useState(initialGateway)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [grant, setGrant] = useState<string[] | null>(null)

  useEffect(() => {
    if (!open || brick !== 'csi' || !connectionId) return
    const ac = new AbortController()
    fetch(`/api/v1/connections/${encodeURIComponent(connectionId)}/storage`, { signal: ac.signal })
      .then(r => r.json())
      .then((body: { data?: StorageRow[] }) => setRows(body.data ?? []))
      .catch(() => { if (!ac.signal.aborted) setRows([]) })
    return () => ac.abort()
  }, [open, brick, connectionId])

  // The storages that hold VM disks, once each; shared unless one node only has it locally.
  const options = useMemo(() => {
    const byName = new Map<string, boolean>()
    for (const r of rows) {
      if (r.enabled === false || !(r.content ?? []).includes('images')) continue
      byName.set(r.storage, (byName.get(r.storage) ?? true) && !!r.shared)
    }
    return [...byName.entries()].map(([storage, shared]) => ({ storage, shared })).sort((a, b) => a.storage.localeCompare(b.storage))
  }, [rows])
  const localPicked = storages.some(s => options.find(o => o.storage === s)?.shared === false)
  const replacing = !!def && !!defaultClass && defaultClass !== storageClassName(def)

  const invalid = brick === 'csi'
    ? storages.length === 0 || (pasted && (!tokenId.trim() || !secret))
    : !range.trim() || !cidr.trim()

  function requestOptions() {
    if (brick !== 'csi') return { range: range.trim(), cidr: cidr.trim(), ...(gateway.trim() ? { gateway: gateway.trim() } : {}) }
    return { storages, ...(def ? { defaultStorage: def } : {}), ...(replacing && makeDefault ? { makeDefault: true } : {}), ...(pasted ? { pastedToken: { tokenId: tokenId.trim(), secret } } : {}) }
  }

  async function install() {
    setBusy(true)
    setFailure(null)
    try {
      const res = await fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/infra`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brick, options: requestOptions() }) })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setFailure({ ...body, error: typeof body?.error === 'string' ? body.error : 'generic' })
        return
      }
      onDone()
      // A pasted token still needs its rights: the commands stay on screen.
      const commands: string[] = Array.isArray(body?.commands) ? body.commands : []
      if (commands.length) setGrant(commands)
      else onClose()
    } catch {
      setFailure({ error: 'generic' })
    } finally {
      setBusy(false)
    }
  }

  const failureText = failure
    ? t(`error.${errorKey(failure.error)}`, {
      missing: (failure.missing ?? []).join(', '),
      nodes: (failure.nodes ?? []).join(', '),
      lb: failure.lb ?? '',
      address: failure.address ?? '',
      detail: failure.pveError ?? '',
      storages: (failure.storages ?? []).join(', '),
    })
    : ''

  let fields: ReactNode
  if (grant) {
    fields = (
      <>
        <Typography variant="body2">{t('dialog.grant')}</Typography>
        <CommandsBlock commands={grant} />
      </>
    )
  } else if (brick === 'csi') {
    fields = (
      <>
        <TextField
          select
          size="small"
          fullWidth
          label={t('dialog.storages')}
          value={storages}
          onChange={e => {
            const list = multiSelectValue(e.target.value)
            setStorages(list)
            if (!list.includes(def)) setDef('')
          }}
          slotProps={{ select: { multiple: true, renderValue: v => (v as string[]).join(', ') } }}
          sx={SMALL_SELECT_SX}
        >
          {options.map(o => <MenuItem key={o.storage} value={o.storage}>{o.storage}</MenuItem>)}
        </TextField>
        {localPicked && <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{t('dialog.localNote')}</Typography>}
        <TextField select size="small" fullWidth label={t('dialog.defaultStorage')} value={def} onChange={e => setDef(e.target.value)} sx={SMALL_SELECT_SX}>
          <MenuItem value="">{t('dialog.none')}</MenuItem>
          {storages.map(s => <MenuItem key={s} value={s}>{s}</MenuItem>)}
        </TextField>
        {replacing && (
          <FormControlLabel control={<Checkbox size="small" checked={makeDefault} onChange={e => setMakeDefault(e.target.checked)} />} label={t('dialog.makeDefault', { name: defaultClass ?? '' })} />
        )}
        {(failure?.error === 'pve_rights' || failure?.error === 'pve_error') && (
          <>
            {!!failure.partial?.length && <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{t('dialog.partial', { items: failure.partial.join(', ') })}</Typography>}
            <Typography variant="body2">{t('dialog.commands')}</Typography>
            <CommandsBlock commands={failure.commands ?? []} />
            <FormControlLabel control={<Checkbox size="small" checked={pasted} onChange={e => setPasted(e.target.checked)} />} label={t('dialog.usePasted')} />
          </>
        )}
        {pasted && (
          <>
            <TextField size="small" fullWidth label={t('dialog.tokenId')} value={tokenId} onChange={e => setTokenId(e.target.value)} placeholder="user@pve!k8s" />
            <TextField size="small" fullWidth type="password" autoComplete="new-password" label={t('dialog.tokenSecret')} value={secret} onChange={e => setSecret(e.target.value)} />
          </>
        )}
      </>
    )
  } else {
    fields = (
      <>
        <TextField size="small" fullWidth required label={t('dialog.range')} value={range} onChange={e => setRange(e.target.value)} placeholder="10.42.0.200-10.42.0.220" helperText={t('dialog.rangeHelp')} />
        <TextField size="small" fullWidth required label={t('dialog.cidr')} value={cidr} onChange={e => setCidr(e.target.value)} placeholder={t('dialog.cidrPlaceholder')} />
        <TextField size="small" fullWidth label={t('dialog.gateway')} value={gateway} onChange={e => setGateway(e.target.value)} placeholder={t('dialog.gatewayPlaceholder')} />
      </>
    )
  }

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={brick === 'csi' ? 'ri-hard-drive-3-line' : 'ri-route-line'} />
        {t(brick === 'csi' ? 'dialog.titleCsi' : 'dialog.titleMetallb')}
      </DialogTitle>
      <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {fields}
        {failure && <Alert severity="error">{failureText}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('dialog.cancel')}</Button>
        {!grant && (
          <Button variant="contained" onClick={install} disabled={busy || invalid} startIcon={busy ? <K8sSpinner size={16} /> : undefined}>
            {t('dialog.install')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
