'use client'

/**
 * Second step of the VMware migration dialog (#317, lots 1 and 2): review and
 * customize the target VM before the job starts.
 *
 * Shows the hardware read from the source VM (cores, sockets, memory) as
 * editable fields, the CPU model of the target (the dialog's quick list plus
 * the node's own models from `cpu-models`), one row per source disk with its
 * target storage (the node's image storages the parent already listed) and
 * whether it is migrated at all, and one row per source NIC with its vSphere
 * network next to the target bridge (physical bridges and SDN VNets from
 * `network-choices`), an optional VLAN tag and an optional model. The parent
 * owns the state; this component only renders and edits it.
 */

import React, { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import Box from '@mui/material/Box'
import Stack from '@mui/material/Stack'
import Typography from '@mui/material/Typography'
import TextField from '@mui/material/TextField'
import Slider from '@mui/material/Slider'
import Checkbox from '@mui/material/Checkbox'
import FormControlLabel from '@mui/material/FormControlLabel'
import Tooltip from '@mui/material/Tooltip'
import FormControl from '@mui/material/FormControl'
import FormHelperText from '@mui/material/FormHelperText'
import InputLabel from '@mui/material/InputLabel'
import Select from '@mui/material/Select'
import MenuItem from '@mui/material/MenuItem'
import Table from '@mui/material/Table'
import TableBody from '@mui/material/TableBody'
import TableCell from '@mui/material/TableCell'
import TableHead from '@mui/material/TableHead'
import TableRow from '@mui/material/TableRow'
import Alert from '@mui/material/Alert'
import Chip from '@mui/material/Chip'
import IconButton from '@mui/material/IconButton'
import CircularProgress from '@mui/material/CircularProgress'
import { useTheme } from '@mui/material/styles'

import BridgePicker from '@/components/hardware/BridgePicker'
import { migrationBridgeOption, sortNaturally } from '@/components/hardware/bridgeChoices'
import { MIGRATION_CPU_TYPES, MIGRATION_CPU_TYPE_DEFAULT } from '@/lib/migration/cpu-type'
import { MIGRATION_NIC_MODELS, MIGRATION_DISK_BUSES, MIGRATION_MAC_MODES, HARDWARE_LIMITS, type MigrationDiskBus, type MigrationMacMode } from '@/lib/migration/target-overrides'
import {
  autoBootBus, effectiveDiskOption, hardwareErrors, mergeCpuModels, nicMacError, nicsChangeMac, scsiBootNeedsDrivers, sourceHardware, vlanTagInvalid,
  type DiskProfileState, type ReviewDiskState, type ReviewHardwareState, type ReviewNicState, type ReviewSource,
} from './migrationReview'

/** The disk options a row can set (ui#1331), with their short label key. */
const DISK_OPTION_CHIPS = [
  { key: 'discard', label: 'reviewDiskOptDiscard' },
  { key: 'iothread', label: 'reviewDiskOptIothread' },
  { key: 'ssd', label: 'reviewDiskOptSsd' },
] as const

/** One target storage of the node, as the step-1 selector lists them (`storages?content=images`). */
export interface StorageChoice {
  storage: string
  type?: string
  avail?: number
}

export interface NetworkChoice {
  name: string
  label: string
  kind: 'bridge' | 'vnet' | 'shared'
}

/** Flatten a `network-choices` answer into picker rows (bridges first, then VNets, each in natural order). */
export function toNetworkChoices(data: unknown): NetworkChoice[] {
  if (!Array.isArray(data)) return []
  const out: NetworkChoice[] = []
  for (const raw of data) {
    const c = raw as Record<string, unknown> | null
    if (!c || typeof c.name !== 'string' || !c.name) continue
    if (c.kind === 'vnet') {
      const display = typeof c.displayName === 'string' && c.displayName !== c.name ? c.displayName : ''
      out.push({ name: c.name, kind: 'vnet', label: `VNet${display ? ` · ${display}` : ''}${typeof c.zone === 'string' && c.zone ? ` · ${c.zone}` : ''}` })
    } else if (c.kind === 'shared') {
      out.push({ name: c.name, kind: 'shared', label: typeof c.label === 'string' && c.label ? c.label : '' })
    } else {
      out.push({ name: c.name, kind: 'bridge', label: typeof c.type === 'string' && c.type !== 'bridge' ? c.type : '' })
    }
  }
  const byName = (c: NetworkChoice) => c.name
  return [...sortNaturally(out.filter(c => c.kind !== 'vnet'), byName), ...sortNaturally(out.filter(c => c.kind === 'vnet'), byName)]
}

// Leading icon of a disk or NIC row: same size and tone as the hardware rows'
// icons, aligned on the label line with the detail line under the label.
const rowLeadSx = { display: 'flex', alignItems: 'flex-start', gap: 1 } as const
const rowIconSx = { fontSize: 15, opacity: 0.7, lineHeight: '20px', display: 'inline-flex', flexShrink: 0 } as const

const SELECT_SX = { '& .MuiInputBase-input.MuiSelect-select': { minHeight: '1.4375em', lineHeight: '1.4375em' } } as const

export interface MigrationReviewStepProps {
  source: ReviewSource | null
  sourceLoading: boolean
  sourceName: string
  targetConnId: string
  targetNode: string
  defaultBridge: string
  canEditVlan: boolean
  cpuType: string
  onCpuTypeChange: (value: string) => void
  hardware: ReviewHardwareState
  onHardwareChange: (next: ReviewHardwareState) => void
  disks: ReviewDiskState[]
  onDisksChange: (next: ReviewDiskState[]) => void
  /** The node's image storages, from the parent's step-1 list. */
  storages: StorageChoice[]
  /**
   * Rendered under the disk table: the parent's per-disk verdicts (warm block
   * storage, free space) and the controls that only apply to some storages
   * (thick LVM zeroing cap, qcow2 conversion), gated by the parent so the
   * same state drives step 1 and this step.
   */
  belowDisks?: React.ReactNode
  nics: ReviewNicState[]
  onNicsChange: (next: ReviewNicState[]) => void
  /**
   * Warm from VMware only (#1000): shows the Bus column of the disk table.
   * `convertGuest` is the launch default of the guest conversion, which
   * decides what "Auto" means for the boot disk and whether forcing SCSI
   * needs drivers the guest may not have.
   */
  busChoice?: { convertGuest: boolean }
  /** Rendered under the CPU type: the parent's EL10 and node-level notes (#1000). */
  cpuNotes?: React.ReactNode
  /** UEFI sources only (#1000): enrol the Microsoft Secure Boot keys in the EFI disk. */
  efiKeys?: { value: boolean; onChange: (value: boolean) => void }
  /** The dialog's disk profile (ui#1331), what a disk gets for an option it does not set. */
  diskProfile: DiskProfileState
}

/** A slider over a value: linear for counts, by steps for memory (as the deploy wizard). */
interface HwSliderScale {
  top: number
  step: number
  max: number
  marks: { value: number; label: string }[]
  toSlider: (v: number) => number
  fromSlider: (s: number) => number
}

const linearScale = (min: number, max: number, marks: number[]): HwSliderScale => ({
  top: max - min,
  step: 1,
  max,
  marks: marks.map(m => ({ value: m - min, label: String(m) })),
  toSlider: v => Math.max(0, Math.min(max, v) - min),
  fromSlider: s => Math.round(s) + min,
})

/** "512 MiB", "4 GiB", "1.5 GiB". */
export function formatMiB(n: number): string {
  if (n < 1024) return `${n} MiB`
  const g = n / 1024
  return `${Number.isInteger(g) ? g : g.toFixed(1)} GiB`
}

/** "40.0 GB" from bytes, the figure the step-1 storage selector shows; empty for an unknown size. */
export function formatGB(bytes: number | undefined): string {
  return bytes && bytes > 0 ? `${(bytes / 1073741824).toFixed(1)} GB` : ''
}

// Memory: one slider stop per mark, interpolated between them, rounded to 256 MiB.
const MEMORY_MARKS = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]
const MEMORY_SCALE: HwSliderScale = {
  top: MEMORY_MARKS.length - 1,
  step: 0.01,
  max: MEMORY_MARKS.at(-1)!,
  marks: MEMORY_MARKS.map((m, i) => ({ value: i, label: formatMiB(m) })),
  toSlider: v => {
    if (v <= MEMORY_MARKS[0]) return 0
    for (let i = 1; i < MEMORY_MARKS.length; i++) {
      if (v <= MEMORY_MARKS[i]) return i - 1 + (v - MEMORY_MARKS[i - 1]) / (MEMORY_MARKS[i] - MEMORY_MARKS[i - 1])
    }
    return MEMORY_MARKS.length - 1
  },
  fromSlider: s => {
    const i = Math.min(Math.floor(s), MEMORY_MARKS.length - 2)
    const v = MEMORY_MARKS[i] + (s - i) * (MEMORY_MARKS[i + 1] - MEMORY_MARKS[i])
    return Math.max(MEMORY_MARKS[0], Math.round(v / 256) * 256)
  },
}

const CORES_SCALE = linearScale(1, 32, [1, 4, 8, 16, 24, 32])
const SOCKETS_SCALE = linearScale(1, 4, [1, 2, 3, 4])

export default function MigrationReviewStep({
  source, sourceLoading, sourceName, targetConnId, targetNode, defaultBridge, canEditVlan,
  cpuType, onCpuTypeChange, hardware, onHardwareChange, disks, onDisksChange, storages, belowDisks, nics, onNicsChange,
  busChoice, efiKeys, cpuNotes, diskProfile,
}: MigrationReviewStepProps) {
  const t = useTranslations()
  const theme = useTheme()
  const [choices, setChoices] = useState<NetworkChoice[]>([])
  const [cpuModels, setCpuModels] = useState<string[]>([...MIGRATION_CPU_TYPES])

  // Target bridges and VNets of the node, and its CPU models. Both lists are
  // best effort: without them the pickers still hold the default bridge and
  // the quick CPU list, so the step never blocks on a slow node.
  useEffect(() => {
    if (!targetConnId || !targetNode) return
    let cancelled = false
    const node = encodeURIComponent(targetNode)
    fetch(`/api/v1/connections/${encodeURIComponent(targetConnId)}/network-choices?node=${node}`)
      .then(r => r.json())
      .then(d => { if (!cancelled) setChoices(toNetworkChoices(d?.data)) })
      .catch(() => { if (!cancelled) setChoices([]) })
    fetch(`/api/v1/connections/${encodeURIComponent(targetConnId)}/nodes/${node}/cpu-models`)
      .then(r => r.json())
      .then(d => { if (!cancelled) setCpuModels(mergeCpuModels(MIGRATION_CPU_TYPES, d?.data)) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [targetConnId, targetNode])

  const base = sourceHardware(source)
  const errors = hardwareErrors(hardware)
  const sectionSx = { p: 2, borderRadius: 1.5, bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)', border: '1px solid', borderColor: 'divider' } as const
  const titleSx = { mb: 1.5, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 } as const

  // Every bridge the rows can show: the node's choices, plus whatever a row
  // already holds (the default bridge of step 1 may come from another list).
  const bridgeOptions = (current: string): NetworkChoice[] => {
    const known = choices.some(c => c.name === current)
    return known || !current ? choices : [{ name: current, kind: 'bridge', label: '' }, ...choices]
  }

  // Every storage a disk row can show: the node's list, plus whatever the row
  // already holds (the step-1 storage may predate a list reload).
  const storageOptions = (current: string): StorageChoice[] => {
    const known = storages.some(s => s.storage === current)
    return known || !current ? storages : [{ storage: current }, ...storages]
  }
  const storageLine = (s: StorageChoice | undefined, fallback: string) => (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
      <i className="ri-hard-drive-2-line" style={{ fontSize: 14, opacity: 0.7 }} />
      <Typography variant="body2" sx={{ fontWeight: 500 }}>{s?.storage || fallback}</Typography>
      {s?.type && <Typography variant="caption" sx={{ opacity: 0.5 }}>({s.type})</Typography>}
    </Box>
  )

  const setHw = (field: keyof ReviewHardwareState, value: string) =>
    onHardwareChange({ ...hardware, [field]: value.replaceAll(/[^0-9]/g, '') })
  const setDisk = (index: number, patch: Partial<ReviewDiskState>) =>
    onDisksChange(disks.map((d, i) => (i === index ? { ...d, ...patch } : d)))
  const setNic = (index: number, patch: Partial<ReviewNicState>) =>
    onNicsChange(nics.map((n, i) => (i === index ? { ...n, ...patch } : n)))

  // "Auto" names what it resolves to on the boot disk, where the rule depends
  // on the guest and on the conversion; on a data disk it keeps the source bus.
  const busLabel = (bus: MigrationDiskBus, boot: boolean) => {
    const name = (b: 'scsi' | 'sata') => t(b === 'scsi' ? 'inventoryPage.esxiMigration.reviewBusScsi' : 'inventoryPage.esxiMigration.reviewBusSata')
    if (bus !== 'auto') return name(bus)
    return boot && busChoice
      ? t('inventoryPage.esxiMigration.reviewBusAutoAs', { bus: name(autoBootBus(source, busChoice.convertGuest)) })
      : t('inventoryPage.esxiMigration.reviewBusAuto')
  }

  const tableSx = { '& td, & th': { px: 0.75, py: 0.75, borderBottom: '1px solid', borderColor: 'divider' }, '& th': { fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5, color: 'text.secondary', fontWeight: 600 } } as const

  // One row per value, as in the deploy wizard: label and value, then a slider
  // for the usual range and a field for an exact value (up to the hard limit).
  // An empty value keeps the source's; the slider shows what will apply.
  const hwRow = (field: keyof ReviewHardwareState, opts: { label: string; icon: string; testId: string; format: (n: number) => string; slider: HwSliderScale }) => {
    const { min, max } = HARDWARE_LIMITS[field]
    const effective = Number(hardware[field]) || base[field] || min
    const sc = opts.slider
    return (
      <Box key={field} data-testid={`${opts.testId}-row`}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline', mb: 0.5 }}>
          <Box component="i" className={opts.icon} sx={{ fontSize: 15, opacity: 0.7, alignSelf: 'center', display: 'inline-flex' }} />
          <Typography variant="caption" sx={{ opacity: 0.7, fontWeight: 600 }}>{opts.label}</Typography>
          <Typography variant="body2" sx={{ fontWeight: 700 }} data-testid={`${opts.testId}-value`}>{opts.format(effective)}</Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary', pl: 1 }}>
            {t('inventoryPage.esxiMigration.reviewSourceValue', { value: base[field] ? opts.format(base[field]) : '?' })}
          </Typography>
        </Stack>
        <Stack direction="row" sx={{ alignItems: 'center' }} spacing={4}>
          <Box sx={{ flex: 1, px: 3 }}>
            <Slider
              size="small"
              value={sc.toSlider(Math.min(effective, sc.max))}
              min={0}
              max={sc.top}
              step={sc.step}
              onChange={(_e, v) => setHw(field, String(sc.fromSlider(v as number)))}
              marks={sc.marks}
              valueLabelDisplay="auto"
              valueLabelFormat={() => opts.format(effective)}
              slotProps={{ input: { 'aria-label': opts.label } }}
              sx={{ '& .MuiSlider-markLabel': { fontSize: '0.65rem' } }}
            />
          </Box>
          <TextField
            size="small"
            type="number"
            value={hardware[field]}
            placeholder={base[field] ? String(base[field]) : ''}
            onChange={e => setHw(field, e.target.value)}
            error={errors[field]}
            helperText={errors[field] ? t('inventoryPage.esxiMigration.reviewRange', { min, max }) : undefined}
            slotProps={{ htmlInput: { min, max, inputMode: 'numeric', 'data-testid': opts.testId } }}
            sx={{ width: 120 }}
          />
        </Stack>
      </Box>
    )
  }

  return (
    <Stack spacing={2} sx={{ mt: 1 }} data-testid="migration-review-step">
      {sourceLoading && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <CircularProgress size={14} />
          <Typography variant="caption">{t('inventoryPage.esxiMigration.reviewLoading')}</Typography>
        </Box>
      )}
      {!sourceLoading && !source && (
        <Alert severity="warning" sx={{ fontSize: 12 }}>{t('inventoryPage.esxiMigration.reviewLoadFailed')}</Alert>
      )}
      {source?.hasVtpm && (
        <Alert severity="warning" sx={{ fontSize: 12 }} data-testid="review-vtpm-warning">
          {t('inventoryPage.esxiMigration.reviewVtpmWarning')}
        </Alert>
      )}

      <Box sx={sectionSx}>
        <Typography variant="subtitle2" sx={titleSx}>{t('inventoryPage.esxiMigration.reviewHardware')}</Typography>
        <Stack spacing={2} sx={{ mb: 2 }}>
          {hwRow('cores', { label: t('inventoryPage.esxiMigration.reviewCores'), icon: 'ri-cpu-line', testId: 'review-cores', format: n => `${n}`, slider: CORES_SCALE })}
          {hwRow('sockets', { label: t('inventoryPage.esxiMigration.reviewSockets'), icon: 'ri-stack-line', testId: 'review-sockets', format: n => `${n}`, slider: SOCKETS_SCALE })}
          {hwRow('memoryMB', { label: t('inventoryPage.esxiMigration.reviewMemory'), icon: 'ri-ram-line', testId: 'review-memory', format: formatMiB, slider: MEMORY_SCALE })}
        </Stack>
        <FormControl fullWidth size="small" data-testid="review-cpu-type">
          <InputLabel>{t('inventoryPage.esxiMigration.cpuType')}</InputLabel>
          <Select
            value={cpuModels.includes(cpuType) ? cpuType : MIGRATION_CPU_TYPE_DEFAULT}
            onChange={e => onCpuTypeChange(String(e.target.value))}
            label={t('inventoryPage.esxiMigration.cpuType')}
            sx={SELECT_SX}
            MenuProps={{ slotProps: { paper: { sx: { maxHeight: 320 } } } }}
          >
            {cpuModels.map(model => (
              <MenuItem key={model} value={model}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <i className="ri-cpu-line" style={{ fontSize: 14, opacity: 0.7 }} />
                  <Typography variant="body2" sx={{ fontWeight: 500 }}>{model}</Typography>
                  {model === MIGRATION_CPU_TYPE_DEFAULT && (
                    <Typography variant="caption" sx={{ opacity: 0.5 }}>({t('inventoryPage.esxiMigration.cpuTypeDefault')})</Typography>
                  )}
                </Box>
              </MenuItem>
            ))}
          </Select>
          {cpuType === 'host' && <FormHelperText>{t('inventoryPage.esxiMigration.cpuTypeHostHint')}</FormHelperText>}
        </FormControl>
        {cpuNotes && <Stack spacing={1} sx={{ mt: 1 }} data-testid="review-cpu-notes">{cpuNotes}</Stack>}
        {efiKeys && (
          <FormControlLabel
            sx={{ mt: 1.5, ml: 0, alignItems: 'flex-start' }}
            control={(
              <Checkbox
                size="small"
                checked={efiKeys.value}
                onChange={(_, v) => efiKeys.onChange(v)}
                sx={{ mt: -0.5 }}
                slotProps={{ input: { 'data-testid': 'review-efi-keys' } as any }}
              />
            )}
            label={(
              <Box>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                  <Box component="i" className="ri-shield-keyhole-line" sx={{ fontSize: 15, opacity: 0.7 }} />
                  <Typography variant="body2" sx={{ fontWeight: 500 }}>{t('inventoryPage.esxiMigration.reviewEfiKeys')}</Typography>
                </Box>
                <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
                  {efiKeys.value ? t('inventoryPage.esxiMigration.reviewEfiKeysOn') : t('inventoryPage.esxiMigration.reviewEfiKeysOff')}
                </Typography>
              </Box>
            )}
          />
        )}
      </Box>

      <Box sx={sectionSx} data-testid="review-disks">
        <Typography variant="subtitle2" sx={titleSx}>{t('inventoryPage.esxiMigration.reviewDisks')}</Typography>
        {disks.length === 0 ? (
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('inventoryPage.esxiMigration.reviewNoDisk')}</Typography>
        ) : (
          <Table size="small" sx={tableSx}>
            <TableHead>
              <TableRow>
                <TableCell>{t('inventoryPage.esxiMigration.reviewDiskName')}</TableCell>
                <TableCell sx={{ minWidth: 220 }}>{t('inventoryPage.esxiMigration.reviewDiskStorage')}</TableCell>
                {busChoice && <TableCell sx={{ width: 150 }}>{t('inventoryPage.esxiMigration.reviewDiskBus')}</TableCell>}
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{t('inventoryPage.esxiMigration.reviewDiskOptions')}</TableCell>
                <TableCell align="center" sx={{ width: 80, whiteSpace: 'nowrap' }}>{t('inventoryPage.esxiMigration.reviewDiskMigrate')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {disks.map((disk, index) => {
                const src = source?.disks[index]
                // The boot disk is always copied: its row never dims and its box is locked.
                const boot = index === 0
                const excluded = !boot && disk.exclude
                return (
                  <TableRow key={index} data-testid={`review-disk-${index}`} style={excluded ? { opacity: 0.45 } : undefined}>
                    <TableCell>
                      <Box sx={rowLeadSx}>
                        <Box component="i" className="ri-hard-drive-3-line" sx={rowIconSx} />
                        <Box sx={{ minWidth: 0 }}>
                          <Typography variant="body2" sx={{ fontWeight: 500 }} noWrap>{src?.label || `disk${index}`}</Typography>
                          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
                            {[formatGB(src?.capacityBytes), src?.fileName].filter(Boolean).join(' · ')}
                          </Typography>
                        </Box>
                      </Box>
                    </TableCell>
                    <TableCell>
                      <FormControl fullWidth size="small" data-testid={`review-disk-${index}-storage`} error={!excluded && !disk.storage} disabled={excluded}>
                        <Select
                          value={disk.storage}
                          onChange={e => setDisk(index, { storage: String(e.target.value) })}
                          displayEmpty
                          sx={SELECT_SX}
                          renderValue={val => storageLine(storages.find(s => s.storage === val), String(val) || t('inventoryPage.esxiMigration.selectStorage'))}
                        >
                          {storageOptions(disk.storage).map(s => (
                            <MenuItem key={s.storage} value={s.storage}>
                              {storageLine(s, s.storage)}
                              {formatGB(s.avail) && (
                                <Typography variant="caption" sx={{ ml: 'auto', pl: 1, opacity: 0.6, whiteSpace: 'nowrap' }}>{formatGB(s.avail)}</Typography>
                              )}
                            </MenuItem>
                          ))}
                        </Select>
                      </FormControl>
                    </TableCell>
                    {busChoice && (
                      <TableCell>
                        <FormControl fullWidth size="small" data-testid={`review-disk-${index}-bus`} disabled={excluded}>
                          <Select
                            value={disk.bus || 'auto'}
                            onChange={e => setDisk(index, { bus: e.target.value as MigrationDiskBus })}
                            sx={SELECT_SX}
                            renderValue={val => busLabel(val as MigrationDiskBus, boot)}
                          >
                            {MIGRATION_DISK_BUSES.map(bus => (
                              <MenuItem key={bus} value={bus}>{busLabel(bus, boot)}</MenuItem>
                            ))}
                          </Select>
                        </FormControl>
                      </TableCell>
                    )}
                    <TableCell>
                      <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'nowrap' }} data-testid={`review-disk-${index}-options`}>
                        {DISK_OPTION_CHIPS.map(opt => {
                          const storageType = storages.find(st => st.storage === disk.storage)?.type
                          const on = effectiveDiskOption(disk, opt.key, diskProfile, storageType)
                          return (
                            <Chip
                              key={opt.key}
                              size="small"
                              label={t(`inventoryPage.esxiMigration.${opt.label}`)}
                              color={on ? 'primary' : 'default'}
                              variant={on ? 'filled' : 'outlined'}
                              disabled={excluded}
                              onClick={() => setDisk(index, { options: { ...disk.options, [opt.key]: !on } })}
                              data-testid={`review-disk-${index}-opt-${opt.key}`}
                              aria-pressed={on}
                              sx={{ height: 22, fontSize: 11 }}
                            />
                          )
                        })}
                      </Box>
                    </TableCell>
                    <TableCell align="center">
                      <Tooltip title={boot ? t('inventoryPage.esxiMigration.reviewDiskBootLocked') : ''} arrow placement="top">
                        <span>
                          <Checkbox
                            size="small"
                            checked={!excluded}
                            disabled={boot}
                            onChange={e => setDisk(index, { exclude: !e.target.checked })}
                            slotProps={{ input: { 'data-testid': `review-disk-${index}-include`, 'aria-label': t('inventoryPage.esxiMigration.reviewDiskMigrate') } as any }}
                          />
                        </span>
                      </Tooltip>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}
        {disks.length > 0 && (
          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 1 }} data-testid="review-disk-options-caption">
            {t('inventoryPage.esxiMigration.reviewDiskOptionsCaption')}
          </Typography>
        )}
        {busChoice && scsiBootNeedsDrivers(disks, busChoice.convertGuest) && (
          <Alert severity="warning" sx={{ fontSize: 12, mt: 1.5 }} data-testid="review-scsi-boot-warning">
            {t('inventoryPage.esxiMigration.reviewScsiBootWarning')}
          </Alert>
        )}
        {belowDisks && <Stack spacing={1} sx={{ mt: 1.5 }} data-testid="review-disks-below">{belowDisks}</Stack>}
      </Box>

      <Box sx={sectionSx}>
        <Typography variant="subtitle2" sx={titleSx}>{t('inventoryPage.esxiMigration.reviewNics')}</Typography>
        {nics.length === 0 ? (
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {t('inventoryPage.esxiMigration.reviewNoNic', { bridge: defaultBridge || 'vmbr0' })}
          </Typography>
        ) : (
          <Table size="small" sx={tableSx}>
            <TableHead>
              <TableRow>
                <TableCell>{t('inventoryPage.esxiMigration.reviewNicAdapter')}</TableCell>
                <TableCell>{t('inventoryPage.esxiMigration.reviewNicSourceNetwork')}</TableCell>
                <TableCell sx={{ minWidth: 160 }}>{t('inventoryPage.esxiMigration.reviewNicBridge')}</TableCell>
                <TableCell sx={{ width: 84, whiteSpace: 'nowrap' }}>{t('inventoryPage.esxiMigration.vlanTag')}</TableCell>
                <TableCell sx={{ width: 104 }}>{t('inventoryPage.esxiMigration.reviewNicModel')}</TableCell>
                <TableCell sx={{ width: 180 }}>{t('inventoryPage.esxiMigration.reviewNicMac')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {nics.map((nic, index) => {
                const src = source?.nics[index]
                const tagBad = vlanTagInvalid(nic.vlanTag)
                const macError = nicMacError(nics, index)
                return (
                  <TableRow key={index} data-testid={`review-nic-${index}`}>
                    <TableCell>
                      <Box sx={rowLeadSx}>
                        <Box component="i" className="ri-network-line" sx={rowIconSx} />
                        <Box sx={{ minWidth: 0 }}>
                          <Typography variant="body2" sx={{ fontWeight: 500 }} noWrap>{src?.label || `net${index}`}</Typography>
                          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
                            {[src?.type, src?.macAddress].filter(Boolean).join(' · ')}
                          </Typography>
                        </Box>
                      </Box>
                    </TableCell>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                        <i className="ri-git-branch-line" style={{ fontSize: 14, opacity: 0.6 }} />
                        <Typography variant="body2" noWrap>{src?.network || '?'}</Typography>
                      </Box>
                    </TableCell>
                    <TableCell>
                      <Box data-testid={`review-nic-${index}-bridge`}>
                        <BridgePicker
                          options={bridgeOptions(nic.bridge).map(migrationBridgeOption)}
                          value={nic.bridge}
                          onChange={bridge => setNic(index, { bridge })}
                          placeholder={t('inventoryPage.esxiMigration.selectBridge')}
                          error={!nic.bridge}
                        />
                      </Box>
                    </TableCell>
                    <TableCell>
                      <TextField
                        size="small"
                        value={canEditVlan ? nic.vlanTag : ''}
                        disabled={!canEditVlan}
                        placeholder={t('inventoryPage.esxiMigration.vlanTagPlaceholder')}
                        onChange={e => setNic(index, { vlanTag: e.target.value.replaceAll(/[^0-9]/g, '') })}
                        error={tagBad}
                        sx={{ width: 72 }}
                        slotProps={{ htmlInput: { inputMode: 'numeric', maxLength: 4, 'data-testid': `review-nic-${index}-vlan` } }}
                      />
                    </TableCell>
                    <TableCell>
                      <FormControl fullWidth size="small" data-testid={`review-nic-${index}-model`}>
                        <Select value={nic.model} onChange={e => setNic(index, { model: String(e.target.value) })} displayEmpty sx={SELECT_SX}>
                          <MenuItem value="">{t('inventoryPage.esxiMigration.reviewNicModelAuto')}</MenuItem>
                          {MIGRATION_NIC_MODELS.map(m => <MenuItem key={m} value={m}>{m}</MenuItem>)}
                        </Select>
                      </FormControl>
                    </TableCell>
                    <TableCell>
                      {/* One control per row: the mode list, or the MAC field once "Custom" is picked (its button goes back to Keep). */}
                      {nic.macMode === 'custom' ? (
                        <Tooltip title={macError ? t(`inventoryPage.esxiMigration.reviewNicMacError_${macError}`) : ''} arrow placement="top">
                          <TextField
                            size="small"
                            value={nic.mac}
                            placeholder="BC:24:11:00:00:00"
                            onChange={e => setNic(index, { mac: e.target.value.replaceAll(/[^0-9A-Fa-f:-]/g, '').slice(0, 17) })}
                            error={macError !== null}
                            sx={{ width: 176 }}
                            slotProps={{ htmlInput: { 'data-testid': `review-nic-${index}-mac`, 'aria-label': t('inventoryPage.esxiMigration.reviewNicMac') }, input: {
                              endAdornment: (
                                <IconButton size="small" edge="end" onClick={() => setNic(index, { macMode: 'keep', mac: '' })} aria-label={t('inventoryPage.esxiMigration.reviewNicMac_keep')} data-testid={`review-nic-${index}-mac-reset`}>
                                  <i className="ri-close-line" style={{ fontSize: 14 }} />
                                </IconButton>
                              ),
                            } }}
                          />
                        </Tooltip>
                      ) : (
                        <FormControl size="small" fullWidth data-testid={`review-nic-${index}-mac-mode`}>
                          <Select value={nic.macMode} onChange={e => setNic(index, { macMode: e.target.value as MigrationMacMode })} sx={SELECT_SX}>
                            {MIGRATION_MAC_MODES.map(m => <MenuItem key={m} value={m}>{t(`inventoryPage.esxiMigration.reviewNicMac_${m}`)}</MenuItem>)}
                          </Select>
                        </FormControl>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}
        {nicsChangeMac(nics) && (
          <Alert severity="warning" sx={{ fontSize: 12, mt: 1.5 }} data-testid="review-mac-warning">
            {t('inventoryPage.esxiMigration.macChangeWarning')}
          </Alert>
        )}
      </Box>
    </Stack>
  )
}
