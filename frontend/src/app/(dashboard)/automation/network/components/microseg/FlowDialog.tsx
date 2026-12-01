'use client'

import { useMemo, useState } from 'react'
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, FormHelperText, InputLabel, MenuItem, Select, Stack,
  TextField, ToggleButton, ToggleButtonGroup, Tooltip,
} from '@mui/material'
import { useTranslations } from 'next-intl'

import { SMALL_SELECT_SX } from '@/components/settings/destinations/DestinationDialogParts'
import { useMergedClusters } from '@/lib/microseg/useMerged'
import { useClusterIPFilter } from '@/lib/microseg/useMicrosegLists'
import { flowSide, selectionText } from '@/lib/microseg/flowSide'
import type { IPFilterGuest, MicrosegFlow, MicrosegSelection, MicrosegZone } from '@/lib/microseg/types'

import { DialogErrorLine, ONE_LINE_SX, useDialogAction } from './dialogParts'
import { GroupGlyph } from './FlowEnd'
import { flowZoneHint, type FlowZoneHint } from './flowZoneHint'
import { FLOW_PROTOS, maskedCidr, validateFlowForm } from './zoneForm'

/** What the dialog hands to onSave: the strict body of POST/PUT /flows without the draft version. */
export type FlowSaveValues = {
  src_zone_id: string
  src_cidr: string
  dst_zone_id: string
  dst_cidr: string
  /** Set only when that end is a group. */
  src_selection_id?: string
  dst_selection_id?: string
  proto: string
  dport: string
  comment: string
  origin: string
}

type Props = {
  flow: MicrosegFlow | null
  zones: MicrosegZone[]
  /** The groups of the policy an end of the flow can be. */
  selections?: readonly MicrosegSelection[]
  /** What a new flow starts from (ignored when editing): the Network flows page prefills the zones and the service. */
  initial?: Partial<Pick<FlowSaveValues, 'src_zone_id' | 'dst_zone_id' | 'proto' | 'dport'>>
  /** The clusters of the policy whose zone members a single-host CIDR is matched against (GET /ipfilter, no Proxmox call). */
  clusterIds?: readonly string[]
  onSave: (values: FlowSaveValues) => Promise<void>
  onClose: () => void
}

type Kind = 'zone' | 'group' | 'cidr'

const HELPER_SX = { ...ONE_LINE_SX, mx: 0 } as const

type SideProps = {
  side: 'src' | 'dst'
  kind: Kind
  zoneId: string
  groupId: string
  cidr: string
  zones: MicrosegZone[]
  selections: readonly MicrosegSelection[]
  error?: string
  disabled: boolean
  /** The other side is a CIDR: a flow is enforced on the guests of a zone, so this side must be one. */
  cidrBlocked: boolean
  /** The zone whose member has the address the CIDR names: offered in its place. */
  hint: FlowZoneHint | null
  onKind: (kind: Kind) => void
  onZone: (id: string) => void
  onGroup: (id: string) => void
  onCidr: (cidr: string) => void
}

/** One side of a flow: a zone or a CIDR, on one line. */
function FlowSide({ side, kind, zoneId, groupId, cidr, zones, selections, error, disabled, cidrBlocked, hint, onKind, onZone, onGroup, onCidr }: SideProps) {
  const t = useTranslations('microsegPilot.policy.flowDialog')
  const tv = useTranslations()
  const masked = kind === 'cidr' ? maskedCidr(cidr) : null
  const message = error ? tv(error, { masked: masked ?? '' }) : undefined
  const shownHint = kind === 'cidr' && !message ? hint : null
  const pickZone = (id: string) => {
    onZone(id)
    onKind('zone')
  }
  // The span carries the tooltip: a disabled button fires no pointer events. A side already on CIDR (a stored flow of
  // before the check) keeps its button, the validation says what is wrong.
  const blocked = cidrBlocked && kind !== 'cidr'
  let adornment
  if (masked) {
    adornment = <Button size='small' onClick={() => onCidr(masked)} sx={{ textTransform: 'none', flexShrink: 0 }}>{t('useMasked', { masked })}</Button>
  } else if (shownHint) {
    adornment = <Button size='small' onClick={() => pickZone(shownHint.zoneId)} sx={{ textTransform: 'none', flexShrink: 0 }}>{t('useZone', { zone: shownHint.zone })}</Button>
  }
  const sideLabel = t(side === 'src' ? 'srcKind' : 'dstKind')
  const zoneLabel = t(side === 'src' ? 'srcZone' : 'dstZone')
  const groupLabel = t(side === 'src' ? 'srcGroup' : 'dstGroup')
  const cidrLabel = t(side === 'src' ? 'srcCidr' : 'dstCidr')
  // A side already on a group that is gone keeps its button: the validation says what is wrong.
  const noGroup = selections.length === 0 && kind !== 'group'

  return (
    <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'flex-start', minWidth: 0 }}>
      <ToggleButtonGroup
        exclusive
        size='small'
        value={kind}
        aria-label={sideLabel}
        disabled={disabled}
        onChange={(_, next: Kind | null) => next && onKind(next)}
        sx={{ flexShrink: 0, height: 40 }}
      >
        <ToggleButton value='zone' sx={{ textTransform: 'none', px: 1.5, borderTopRightRadius: 0, borderBottomRightRadius: 0 }}>{t('kindZone')}</ToggleButton>
        <Tooltip title={noGroup ? t('noGroups') : ''}>
          <Box component='span' sx={{ display: 'inline-flex', ml: '-1px' }}>
            <ToggleButton value='group' disabled={disabled || noGroup} sx={{ textTransform: 'none', px: 1.5, borderRadius: 0 }}>{t('kindGroup')}</ToggleButton>
          </Box>
        </Tooltip>
        <Tooltip title={blocked ? t('cidrBlocked') : ''}>
          <Box component='span' sx={{ display: 'inline-flex', ml: '-1px' }}>
            <ToggleButton value='cidr' disabled={disabled || blocked} sx={{ textTransform: 'none', px: 1.5, borderTopLeftRadius: 0, borderBottomLeftRadius: 0 }}>{t('kindCidr')}</ToggleButton>
          </Box>
        </Tooltip>
      </ToggleButtonGroup>
      {kind === 'zone' && (
        <FormControl size='small' fullWidth error={!!message} sx={SMALL_SELECT_SX} disabled={disabled}>
          <InputLabel id={`flow-${side}-zone-label`}>{zoneLabel}</InputLabel>
          <Select labelId={`flow-${side}-zone-label`} label={zoneLabel} value={zoneId} onChange={e => onZone(e.target.value)}>
            {zones.map(z => <MenuItem key={z.id} value={z.id}>{z.name}</MenuItem>)}
          </Select>
        </FormControl>
      )}
      {kind === 'group' && (
        <FormControl size='small' fullWidth error={!!message} sx={SMALL_SELECT_SX} disabled={disabled}>
          <InputLabel id={`flow-${side}-group-label`}>{groupLabel}</InputLabel>
          <Select
            labelId={`flow-${side}-group-label`}
            label={groupLabel}
            value={selections.some(s => s.id === groupId) ? groupId : ''}
            onChange={e => onGroup(e.target.value)}
            renderValue={id => <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><GroupGlyph color={selections.find(s => s.id === id)?.color} />{selectionText(selections.find(s => s.id === id), id)}</Box>}
          >
            {selections.map(s => (
              <MenuItem key={s.id} value={s.id}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}><GroupGlyph color={s.color} />{selectionText(s, s.id)}</Box>
              </MenuItem>
            ))}
          </Select>
          {message && <FormHelperText sx={HELPER_SX}>{message}</FormHelperText>}
        </FormControl>
      )}
      {kind === 'cidr' && (
        <TextField
          label={cidrLabel}
          value={cidr}
          onChange={e => onCidr(e.target.value)}
          disabled={disabled}
          error={!!message}
          helperText={message ?? (shownHint ? t('zoneHint', { addr: shownHint.addr, guest: shownHint.guest, zone: shownHint.zone }) : undefined)}
          placeholder='10.0.0.0/24'
          size='small'
          fullWidth
          slotProps={{
            formHelperText: { sx: HELPER_SX },
            input: adornment ? { endAdornment: adornment } : undefined,
          }}
        />
      )}
    </Box>
  )
}

/**
 * The zone members of the clusters, with their addresses, as the engine's last full run saw them. A cluster not yet
 * computed, or whose read failed, gives none: the dialog then offers no zone, nothing else changes.
 */
function useZoneMembers(clusterIds: readonly string[] | undefined): IPFilterGuest[] {
  const reads = useMergedClusters(clusterIds ?? [], useClusterIPFilter)
  return useMemo(() => (clusterIds ?? []).flatMap(id => {
    const data = reads.byCluster[id]
    return data?.computed && !(id in reads.errors) ? data.guests : []
  }), [clusterIds, reads])
}

/** Create or edit a flow: source, destination, protocol, ports, comment. */
export default function FlowDialog({ flow, zones, selections = [], initial, clusterIds, onSave, onClose }: Props) {
  const t = useTranslations()
  const td = useTranslations('microsegPilot.policy.flowDialog')
  const editing = flow !== null
  const kindOf = (end: 'src' | 'dst'): Kind => (flow ? flowSide(flow, end).kind : 'zone')
  const [srcKind, setSrcKind] = useState<Kind>(kindOf('src'))
  const [dstKind, setDstKind] = useState<Kind>(kindOf('dst'))
  const seed = flow ?? initial
  const [src, setSrc] = useState({ zone: seed?.src_zone_id ?? '', group: flow?.src_selection_id ?? '', cidr: flow?.src_cidr ?? '' })
  const [dst, setDst] = useState({ zone: seed?.dst_zone_id ?? '', group: flow?.dst_selection_id ?? '', cidr: flow?.dst_cidr ?? '' })
  const [proto, setProto] = useState(seed?.proto ?? 'tcp')
  const [dport, setDport] = useState(seed?.dport ?? '')
  const [comment, setComment] = useState(flow?.comment ?? '')
  const { busy, error, run } = useDialogAction()
  const members = useZoneMembers(clusterIds)

  const cleanCidr = (kind: Kind, value: string) => (kind === 'cidr' ? value.trim() : '')
  const values = {
    src_zone_id: srcKind === 'zone' ? src.zone : '',
    src_cidr: cleanCidr(srcKind, src.cidr),
    dst_zone_id: dstKind === 'zone' ? dst.zone : '',
    dst_cidr: cleanCidr(dstKind, dst.cidr),
    // Sent only for an end that is a group: the others keep the body they always had.
    ...(srcKind === 'group' ? { src_selection_id: src.group } : {}),
    ...(dstKind === 'group' ? { dst_selection_id: dst.group } : {}),
    proto,
    dport: dport.trim(),
  }
  const errors = validateFlowForm(values, selections.map(s => s.id))
  // An empty side is not an error to shout about: the button just stays disabled.
  const shown = (key: 'src' | 'dst') => (errors[key] && !errors[key].endsWith('.sideRequired') ? errors[key] : undefined)
  const hintOf = (kind: Kind, cidr: string) => (kind === 'cidr' ? flowZoneHint(cidr, members, zones) : null)

  const submit = () => {
    if (Object.keys(errors).length > 0) return
    void run(() => onSave({ ...values, comment: comment.trim(), origin: flow?.origin || 'manual' }))
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='sm' fullWidth aria-labelledby='microseg-flow-title'>
      <DialogTitle id='microseg-flow-title' sx={ONE_LINE_SX}>{editing ? td('editTitle') : td('createTitle')}</DialogTitle>
      {/* MUI zeroes the top padding of a content right under its title: the label of the first field would be cut. */}
      <DialogContent sx={{ '&&': { pt: 2.5 } }}>
        <Stack spacing={2}>
          <FlowSide
            side='src' kind={srcKind} zoneId={src.zone} groupId={src.group} cidr={src.cidr} zones={zones} selections={selections} error={shown('src')} disabled={busy}
            cidrBlocked={dstKind === 'cidr'} hint={hintOf(srcKind, src.cidr)}
            onKind={setSrcKind} onZone={zone => setSrc(prev => ({ ...prev, zone }))} onGroup={group => setSrc(prev => ({ ...prev, group }))} onCidr={cidr => setSrc(prev => ({ ...prev, cidr }))}
          />
          <FlowSide
            side='dst' kind={dstKind} zoneId={dst.zone} groupId={dst.group} cidr={dst.cidr} zones={zones} selections={selections} error={shown('dst')} disabled={busy}
            cidrBlocked={srcKind === 'cidr'} hint={hintOf(dstKind, dst.cidr)}
            onKind={setDstKind} onZone={zone => setDst(prev => ({ ...prev, zone }))} onGroup={group => setDst(prev => ({ ...prev, group }))} onCidr={cidr => setDst(prev => ({ ...prev, cidr }))}
          />
          <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'flex-start' }}>
            <FormControl size='small' sx={{ ...SMALL_SELECT_SX, width: 140, flexShrink: 0 }} disabled={busy}>
              <InputLabel id='flow-proto-label'>{td('proto')}</InputLabel>
              <Select
                labelId='flow-proto-label'
                label={td('proto')}
                value={proto}
                onChange={e => setProto(e.target.value)}
              >
                {FLOW_PROTOS.map(p => <MenuItem key={p} value={p}>{p}</MenuItem>)}
              </Select>
            </FormControl>
            <TextField
              label={td('dport')}
              value={dport}
              onChange={e => setDport(e.target.value)}
              disabled={busy}
              error={!!errors.dport}
              helperText={errors.dport ? t(errors.dport) : td('dportHint')}
              size='small'
              fullWidth
              slotProps={{ formHelperText: { sx: HELPER_SX } }}
            />
          </Box>
          <TextField label={td('comment')} value={comment} onChange={e => setComment(e.target.value)} disabled={busy} size='small' fullWidth slotProps={{ htmlInput: { maxLength: 200 } }} />
          {error && <DialogErrorLine message={error} />}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
        <Button onClick={submit} variant='contained' disabled={busy || Object.keys(errors).length > 0}>
          {editing ? td('save') : td('create')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
