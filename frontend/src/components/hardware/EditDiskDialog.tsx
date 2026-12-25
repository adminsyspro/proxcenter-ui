'use client'

import React, { useState, useEffect, useMemo, useCallback } from 'react'
import { useTranslations } from 'next-intl'

import {
  Dialog,
  DialogContent,
  DialogActions,
  DialogTitle,
  Button,
  TextField,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  FormControlLabel,
  Checkbox,
  Box,
  Typography,
  Stack,
  Alert,
  CircularProgress,
  LinearProgress,
  Tabs,
  Tab,
  type TabProps,
  Tooltip,
  Radio,
  RadioGroup,
} from '@mui/material'

import { replaceCdromMedia } from '@/lib/proxmox/cdrom'
import { parsePveSize } from '@/lib/proxmox/diskSize'
import { formatBytes } from '@/utils/format'
import { vmDiskFormats } from '@/lib/proxmox/storage'
import AppDialogTitle from '@/components/ui/AppDialogTitle'
import NumericTextField from '@/components/ui/NumericTextField'
import { DetachConfirmDialog } from './DetachConfirmDialog'
import { useDiskSnapshotGuard } from './DiskSnapshotRefsAlert'
import { IsoUploadControls, type IsoStorageRow } from './IsoUploadControls'
import type { StoragePolicyCaps } from './utils'
import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { tenantStorageLabel, unnamedStorageIds } from '@/lib/vdc/tenantStorageLabel'

// Renders a QoS cap for a disabled, policy-driven field: empty for "no limit
// on that axis" rather than "0", so a null cap doesn't read as a zero limit.
const capValue = (v: number | null | undefined): string => (v === null || v === undefined ? '' : String(v))

type ResizeUnit = 'M' | 'G' | 'T'

const MIB = 1024 ** 2
const RESIZE_UNIT_MB: Record<ResizeUnit, number> = { M: 1, G: 1024, T: 1024 ** 2 }

// Opens the resize field on the current size in the largest unit it fills, so a
// 512M disk starts at 512 MB and not at a rounded-up 1 GB, nor at 512 GB (#1036).
function initialResizeSize(size: string): { value: string; unit: ResizeUnit } {
  const mb = parsePveSize(size) / MIB
  let unit: ResizeUnit = 'M'

  if (mb >= RESIZE_UNIT_MB.T) unit = 'T'
  else if (mb >= RESIZE_UNIT_MB.G) unit = 'G'

  return { value: String(Number((mb / RESIZE_UNIT_MB[unit]).toFixed(3))), unit }
}

// ==================== EDIT DISK DIALOG ====================
type EditDiskDialogProps = {
  open: boolean
  onClose: () => void
  onSave: (config: any) => Promise<void>
  onDelete: () => Promise<void>
  canEditHardware: boolean
  canChangeMedia: boolean
  onResize?: (newSize: string) => Promise<void>
  onMoveStorage?: (targetStorage: string, deleteSource: boolean, format?: string) => Promise<void>
  connId?: string
  node?: string
  /** qemu | lxc, with vmid: needed to check which snapshots hold the disk (#1004). */
  guestType?: string
  vmid?: string
  canDeleteSnapshots?: boolean
  disk: {
    id: string
    size: string
    storage: string
    format?: string
    cache?: string
    iothread?: boolean
    discard?: boolean
    ssd?: boolean
    backup?: boolean
    replicate?: boolean
    aio?: string
    ro?: boolean
    mbps_rd?: number
    mbps_wr?: number
    iops_rd?: number
    iops_wr?: number
    isCdrom?: boolean
    isUnused?: boolean
    isEfi?: boolean
    isTpm?: boolean
    rawValue?: string
  } | null
  existingDisks?: string[]
  /** Controller the disk sits on ("VirtIO SCSI single", "SATA"…), shown next to its size (#1000). */
  controller?: string
  availableStorages?: Array<{ storage: string; type: string; avail?: number; total?: number; used?: number; formats?: string[]; defaultFormat?: string; policy?: StoragePolicyCaps }>
  initialTab?: number
  /** The guest runs: PVE refuses to move a TPM state then (roadmap#193). */
  guestRunning?: boolean
}

// A disabled Tab passes no pointer events, so the reason hangs on a wrapper.
// The props Tabs hands its children (value, selected, onChange...) go through.
function TooltipTab({ tooltip, ...tabProps }: Readonly<{ tooltip: string } & TabProps>) {
  return (
    <Tooltip title={tooltip}>
      <span>
        <Tab {...tabProps} />
      </span>
    </Tooltip>
  )
}

export function EditDiskDialog({ open, onClose, onSave, onDelete, canEditHardware, canChangeMedia, onResize, onMoveStorage, connId, node, guestType, vmid, canDeleteSnapshots = false, disk, existingDisks, controller, availableStorages, initialTab, guestRunning = false }: Readonly<EditDiskDialogProps>) {
  const t = useTranslations()
  // A vDC tenant reads the storage policy, never the provider storage id
  // (lib/vdc/tenantStorageLabel); it gets no storage capacity either.
  const isVdcTenant = useIsVdcTenant()
  const [tab, setTab] = useState(initialTab ?? 0)

  useEffect(() => {
    if (open) setTab(initialTab ?? 0)
  }, [open, initialTab])
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [moving, setMoving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Resize state
  const [newSize, setNewSize] = useState('')
  const [sizeUnit, setSizeUnit] = useState<ResizeUnit>('G')

  // Move storage state
  const [targetStorage, setTargetStorage] = useState('')
  const [deleteSource, setDeleteSource] = useState(true)
  const [targetFormat, setTargetFormat] = useState('')
  const [storages, setStorages] = useState<Array<{ storage: string; type: string; avail?: number; total?: number; used?: number; formats?: string[]; defaultFormat?: string; policy?: StoragePolicyCaps }>>([])
  const storageName = (s: { storage: string; policy?: { name?: string | null } | null }) =>
    isVdcTenant ? tenantStorageLabel(s, t, undefined, unnamedStorageIds(storages)) : s.storage
  const [storagesLoading, setStoragesLoading] = useState(false)

  // Snapshots still holding this disk's volume (#1004): PVE then refuses a
  // move with "delete source" and the removal of the disk once unused.
  const { held: heldBySnapshots, renderAlert: snapshotRefsAlert } = useDiskSnapshotGuard({
    open, connId, type: guestType, node, vmid, canDeleteSnapshots,
    diskId: disk?.isCdrom ? null : disk?.id,
  })

  // Disk config (éditable)
  const [cache, setCache] = useState('none')
  const [discard, setDiscard] = useState(false)
  const [iothread, setIothread] = useState(false)
  const [ssdEmulation, setSsdEmulation] = useState(false)
  const [backup, setBackup] = useState(true)
  const [skipReplication, setSkipReplication] = useState(false)
  const [asyncIo, setAsyncIo] = useState('io_uring')
  const [readOnly, setReadOnly] = useState(false)

  // Bandwidth limits
  const [mbpsRd, setMbpsRd] = useState('')
  const [mbpsWr, setMbpsWr] = useState('')
  const [iopsRd, setIopsRd] = useState('')
  const [iopsWr, setIopsWr] = useState('')

  // Compute supported formats for the selected target storage
  const selectedTargetStorageObj = useMemo(
    () => storages.find(s => s.storage === targetStorage),
    [storages, targetStorage]
  )
  // The API answers with the formats the storage itself accepts, which is the
  // only way to know that a PVE 9 LVM storage takes qcow2 (issue #735). An
  // older payload, or a caller who cannot read the storage config, falls back
  // to the type-based table.
  const supportedFormats = useMemo(
    () => {
      if (!selectedTargetStorageObj) return ['raw', 'qcow2', 'vmdk']

      return selectedTargetStorageObj.formats?.length
        ? selectedTargetStorageObj.formats
        : vmDiskFormats({ type: selectedTargetStorageObj.type }).formats
    },
    [selectedTargetStorageObj]
  )
  const supportsMultipleFormats = supportedFormats.length > 1

  // Storage the disk currently sits on, parsed from its raw config rather
  // than `disk.storage` so it stays correct even if that field is ever
  // repurposed for a display label. When a vDC storage policy governs that
  // storage, the server strips-and-stamps QoS regardless of what the client
  // sends (Task 14): the Bandwidth tab locks to the policy's own caps and
  // handleSave stops pushing mbps_*/iops_* options.
  const diskStorageId = useMemo(() => disk?.rawValue?.split(':')[0], [disk?.rawValue])
  const selectedPolicy = useMemo(
    () => storages.find(s => s.storage === diskStorageId)?.policy,
    [storages, diskStorageId]
  )

  // Reset format when target storage changes and current format is not supported
  useEffect(() => {
    if (targetFormat && !supportedFormats.includes(targetFormat)) {
      setTargetFormat('')
    }
  }, [targetStorage, supportedFormats, targetFormat])

  // CDROM state
  const [cdromMode, setCdromMode] = useState<'iso' | 'physical' | 'none'>('none')
  const [isoStorage, setIsoStorage] = useState('')
  const [isoImage, setIsoImage] = useState('')
  const [isoStorages, setIsoStorages] = useState<IsoStorageRow[]>([])
  const [isoImages, setIsoImages] = useState<string[]>([])
  const [isoLoading, setIsoLoading] = useState(false)
  const [cdromSaving, setCdromSaving] = useState(false)
  // A tenant upload/delete in progress on the ISO library (#894).
  const [isoBusy, setIsoBusy] = useState(false)

  // Unused disk reassign state
  const [reassignBus, setReassignBus] = useState<'scsi' | 'virtio' | 'sata' | 'ide'>('scsi')
  const [reassignIndex, setReassignIndex] = useState(0)
  const [reassigning, setReassigning] = useState(false)

  // Charger les valeurs du disque
  useEffect(() => {
    if (open && disk) {
      // CDROM-specific init
      if (disk.isCdrom) {
        const raw = disk.rawValue || ''
        if (raw === 'cdrom') {
          // Physical CD/DVD drive
          setCdromMode('physical')
          setIsoStorage('')
          setIsoImage('')
        } else if (disk.storage === 'none' || raw === 'none,media=cdrom') {
          setCdromMode('none')
          setIsoStorage('')
          setIsoImage('')
        } else if (raw.includes('media=cdrom') && disk.storage && disk.storage !== 'none') {
          setCdromMode('iso')
          setIsoStorage(disk.storage)
          // Extract ISO filename from raw value like "local:iso/debian.iso,media=cdrom"
          const isoMatch = /^[^:]+:iso\/(.+?)(?:,|$)/.exec(raw)
          setIsoImage(isoMatch ? isoMatch[1] : '')
        } else {
          setCdromMode('none')
          setIsoStorage('')
          setIsoImage('')
        }
      }

      setCache(disk.cache || 'none')
      setDiscard(disk.discard || false)
      setIothread(disk.iothread || false)
      setSsdEmulation(disk.ssd || false)
      setBackup(disk.backup !== false)
      setSkipReplication(disk.replicate === false)
      setAsyncIo(disk.aio || 'io_uring')
      setReadOnly(disk.ro || false)
      setMbpsRd(disk.mbps_rd ? String(disk.mbps_rd) : '')
      setMbpsWr(disk.mbps_wr ? String(disk.mbps_wr) : '')
      setIopsRd(disk.iops_rd ? String(disk.iops_rd) : '')
      setIopsWr(disk.iops_wr ? String(disk.iops_wr) : '')

      // Initialiser la taille pour le resize
      const initialSize = initialResizeSize(disk.size)

      setNewSize(initialSize.value)
      setSizeUnit(initialSize.unit)

      // Réinitialiser le move storage
      setTargetStorage('')
      setDeleteSource(true)
      setTargetFormat('')
      setError(null)
      setTab(initialTab ?? 0)
    }
  }, [open, disk, initialTab])

  // Load ISO storages for CDROM
  useEffect(() => {
    if (!open || !disk?.isCdrom || !connId || !node) return
    const loadIsoStorages = async () => {
      try {
        const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/storages?content=iso`)
        if (res.ok) {
          const json = await res.json()
          setIsoStorages((json.data || []).filter((s: any) => s.content?.includes('iso')))
        }
      } catch {}
    }
    void loadIsoStorages()
  }, [open, disk?.isCdrom, connId, node])

  // Load ISO images for selected storage. Callable so the upload/delete
  // controls can refresh the list without waiting for a dependency change.
  const loadIsoImages = useCallback(async () => {
    if (!open || !disk?.isCdrom || !connId || !node || !isoStorage) {
      setIsoImages([])
      return
    }
    setIsoLoading(true)
    try {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(isoStorage)}/content?content=iso`)
      if (res.ok) {
        const json = await res.json()
        setIsoImages((json.data || []).map((i: any) => {
          // volid looks like "local:iso/debian.iso" — extract filename
          const m = i.volid?.match(/iso\/(.+)$/)
          return m ? m[1] : i.volid || ''
        }).filter(Boolean))
      }
    } catch {}
    finally { setIsoLoading(false) }
  }, [open, disk?.isCdrom, connId, node, isoStorage])

  useEffect(() => {
    void loadIsoImages()
  }, [loadIsoImages])

  // Charger les storages disponibles
  useEffect(() => {
    if (open && connId && node && !availableStorages) {
      const loadStorages = async () => {
        setStoragesLoading(true)

        try {
          const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/storages?content=images`)

          if (res.ok) {
            const json = await res.json()

            setStorages(json.data || [])
          }
        } catch (e) {
          console.error('Error loading storages:', e)
        } finally {
          setStoragesLoading(false)
        }
      }

      void loadStorages()
    } else if (availableStorages) {
      setStorages(availableStorages)
    }
  }, [open, connId, node, availableStorages])

  // Taille actuelle et nouvelle taille en MB pour la comparaison
  const currentSizeMb = useMemo(() => parsePveSize(disk?.size) / MIB, [disk?.size])
  const newSizeMb = useMemo(() => (Number.parseFloat(newSize) || 0) * RESIZE_UNIT_MB[sizeUnit], [newSize, sizeUnit])
  const increase = Number(((newSizeMb - currentSizeMb) / RESIZE_UNIT_MB[sizeUnit]).toFixed(3))

  // PVE only resizes a disk on a storage bus: the EFI vars and TPM state
  // volumes keep the size their firmware expects (#1036).
  const canResize = !!onResize && !disk?.isEfi && !disk?.isTpm
  // PVE: "cannot move TPM state while VM is running" (EFI and data disks do move online).
  const tpmMoveBlocked = guestRunning && (!!disk?.isTpm || /^tpmstate\d+$/.test(disk?.id || ''))

  const handleResize = async () => {
    if (!disk || !onResize || !canResize) return

    if (newSizeMb <= currentSizeMb) {
      setError(t('common.error'))

return
    }

    setResizing(true)
    setError(null)

    try {
      await onResize(`+${Math.ceil(newSizeMb - currentSizeMb)}M`)
      onClose()
    } catch (e: any) {
      setError(e.message || t('errors.updateError'))
    } finally {
      setResizing(false)
    }
  }

  const handleMoveStorage = async () => {
    if (!disk || !onMoveStorage || !targetStorage) return

    if (targetStorage === disk.storage) {
      setError(t('common.select'))

return
    }

    setMoving(true)
    setError(null)

    try {
      await onMoveStorage(targetStorage, deleteSource && !heldBySnapshots, targetFormat || undefined)
      onClose()
    } catch (e: any) {
      setError(e.message || t('errors.moveError'))
    } finally {
      setMoving(false)
    }
  }

  const handleSave = async () => {
    if (!disk) return

    setSaving(true)
    setError(null)

    try {
      // Extract the volume part (storage:image) and size from rawValue
      // rawValue looks like "local-lvm:vm-102-disk-0,size=32G,cache=writeback,..."
      const raw = disk.rawValue || ''
      const rawParts = raw.split(',')
      // Keep volume (first part) and size
      const baseParts: string[] = [rawParts[0]]
      const sizeParam = rawParts.find(p => p.startsWith('size='))
      if (sizeParam) baseParts.push(sizeParam)

      // Build new options
      if (cache !== 'none') baseParts.push(`cache=${cache}`)
      if (discard) baseParts.push('discard=on')
      if (iothread) baseParts.push('iothread=1')
      if (ssdEmulation) baseParts.push('ssd=1')
      if (!backup) baseParts.push('backup=0')
      if (skipReplication) baseParts.push('replicate=0')
      if (asyncIo !== 'io_uring') baseParts.push(`aio=${asyncIo}`)
      if (readOnly) baseParts.push('ro=1')
      // Skipped entirely when a storage policy governs the disk's storage:
      // the server strips-and-stamps its own caps anyway, so pushing the
      // (disabled, grayed-out) fields would just send dead values.
      if (!selectedPolicy) {
        if (mbpsRd) baseParts.push(`mbps_rd=${mbpsRd}`)
        if (mbpsWr) baseParts.push(`mbps_wr=${mbpsWr}`)
        if (iopsRd) baseParts.push(`iops_rd=${iopsRd}`)
        if (iopsWr) baseParts.push(`iops_wr=${iopsWr}`)
      }

      await onSave(baseParts.join(','))
      onClose()
    } catch (e: any) {
      setError(e.message || t('errors.updateError'))
    } finally {
      setSaving(false)
    }
  }

  const handleCdromSave = async () => {
    if (!disk || !(canChangeMedia || canEditHardware) || (cdromMode === 'physical' && !canEditHardware)) return
    setCdromSaving(true)
    setError(null)
    try {
      let value: string
      if (cdromMode === 'iso' && isoStorage && isoImage) {
        value = replaceCdromMedia(disk.rawValue || 'none,media=cdrom', `${isoStorage}:iso/${isoImage}`)
      } else if (cdromMode === 'physical') {
        value = 'cdrom'
      } else {
        value = replaceCdromMedia(disk.rawValue || 'none,media=cdrom', 'none')
      }
      await onSave(value)
      onClose()
    } catch (e: any) {
      setError(e.message || 'Error')
    } finally {
      setCdromSaving(false)
    }
  }

  // Auto-calculate next free index for reassign bus
  useEffect(() => {
    if (!open || !disk?.isUnused || !existingDisks) return
    const prefix = reassignBus === 'virtio' ? 'virtio' : reassignBus
    const usedIndexes = existingDisks
      .filter(d => d.startsWith(prefix))
      .map(d => { const m = /^(\d+)$/.exec(d.slice(prefix.length)); return m ? Number.parseInt(m[1]) : -1 })
      .filter(i => i >= 0)
    let next = 0
    while (usedIndexes.includes(next)) next++
    setReassignIndex(next)
  }, [open, disk?.isUnused, existingDisks, reassignBus])

  const handleReassign = async () => {
    if (!disk) return
    setReassigning(true)
    setError(null)
    try {
      const targetId = reassignBus === 'virtio' ? `virtio${reassignIndex}` : `${reassignBus}${reassignIndex}`
      // Two-step to avoid orphaning the volume: if we send both assignment
      // and `delete: unusedN` in a single PUT and PVE fails mid-way (e.g.
      // volume not found on storage), the unused entry is already gone AND
      // the new assignment never lands — volume becomes orphaned on disk.
      // Step 1: assign to the new bus. On success, PVE auto-removes the
      // unused entry in most cases. On failure, unused stays intact so
      // the user can retry.
      await onSave({ [targetId]: disk.rawValue })
      // Step 2: best-effort cleanup. If PVE already removed the unused
      // entry, this errors harmlessly.
      try {
        await onSave({ delete: disk.id })
      } catch {
        // non-fatal: volume is already assigned to the new bus
      }
      onClose()
    } catch (e: any) {
      setError(e.message || 'Error')
    } finally {
      setReassigning(false)
    }
  }

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [confirmDetachOpen, setConfirmDetachOpen] = useState(false)

  const handleDeleteClick = useCallback(() => {
    if (!disk || !canEditHardware) return
    setConfirmDeleteOpen(true)
  }, [disk, canEditHardware])

  const handleDeleteConfirm = useCallback(async () => {
    if (!canEditHardware) return
    setConfirmDeleteOpen(false)
    setDeleting(true)
    setError(null)

    try {
      await onDelete()
      onClose()
    } catch (e: any) {
      setError(e.message || t('errors.deleteError'))
    } finally {
      setDeleting(false)
    }
  }, [onDelete, onClose, t, canEditHardware])

  // Replaces the native confirm() that was here before. Using a MUI Dialog
  // is required by our codebase conventions (feedback_modals_mui.md) and also
  // looks consistent with the rest of the app.
  const handleDelete = handleDeleteClick

  if (!disk) return null

  const isWorking = saving || deleting || resizing || moving || cdromSaving || reassigning || isoBusy

  const detachConfirmDialog = disk ? (
    <DetachConfirmDialog
      open={confirmDetachOpen}
      diskId={disk.id}
      onClose={() => setConfirmDetachOpen(false)}
      onConfirm={async () => { await onDelete() }}
    />
  ) : null

  // MUI confirmation dialog for disk deletion (replaces native confirm()).
  // Rendered as a sibling to every main dialog variant below via a Fragment.
  const deleteConfirmDialog = (
    <Dialog
      open={confirmDeleteOpen && canEditHardware}
      onClose={() => setConfirmDeleteOpen(false)}
      maxWidth="xs"
      fullWidth
    >
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1.5, pb: 1 }}>
        <Box sx={{ width: 36, height: 36, borderRadius: 1, bgcolor: 'error.main', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <i className="ri-delete-bin-line" style={{ fontSize: 20, color: '#fff' }} />
        </Box>
        {t('hardware.confirmDeleteTitle', { defaultMessage: 'Delete disk' })}
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2">
          {t('hardware.confirmDeleteDisk', { id: disk.id })}
        </Typography>
        {disk.isCdrom && (
          <Typography variant="caption" sx={{ color: 'text.secondary', mt: 1, display: 'block' }}>
            {t('hardware.confirmDeleteCdromHint', { defaultMessage: 'The CD/DVD drive and its ISO mapping will be removed from the VM configuration.' })}
          </Typography>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={() => setConfirmDeleteOpen(false)}>{t('common.cancel')}</Button>
        <Button
          variant="contained"
          color="error"
          onClick={handleDeleteConfirm}
          startIcon={deleting ? <CircularProgress size={16} color="inherit" /> : <i className="ri-delete-bin-line" />}
          disabled={deleting}
        >
          {t('common.delete')}
        </Button>
      </DialogActions>
    </Dialog>
  )

  // ── CDROM Dialog ──────────────────────────────────────────
  if (disk.isCdrom) {
    return (
      <>{deleteConfirmDialog}<Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
        <AppDialogTitle onClose={onClose} icon={<i className="ri-disc-line" style={{ fontSize: 24 }} />}>
          {disk.id} (CD/DVD)
        </AppDialogTitle>

        <DialogContent>
          {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}

          <RadioGroup value={cdromMode} onChange={(e) => setCdromMode(e.target.value as any)}>
            {/* Option 1: ISO image */}
            <FormControlLabel value="iso" control={<Radio />} label={
              <Typography variant="body2" sx={{ fontWeight: 500 }}>
                {t('hardware.cdrom.useIso')}
              </Typography>
            } />
            {cdromMode === 'iso' && (
              <Box sx={{ pl: 4, pb: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <FormControl fullWidth size="small">
                  <InputLabel>Storage</InputLabel>
                  <Select value={isoStorage} onChange={(e) => { setIsoStorage(e.target.value); setIsoImage('') }} label="Storage">
                    {isoStorages.map(s => (
                      <MenuItem key={s.storage} value={s.storage}>
                        {s.storage} <Typography component="span" variant="caption" sx={{ ml: 1, opacity: 0.6 }}>({s.type})</Typography>
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
                <FormControl fullWidth size="small">
                  <InputLabel>ISO Image</InputLabel>
                  <Select
                    value={isoImage}
                    onChange={(e) => setIsoImage(e.target.value)}
                    label="ISO Image"
                    disabled={!isoStorage || isoLoading}
                  >
                    {isoLoading ? (
                      <MenuItem disabled><CircularProgress size={16} sx={{ mr: 1 }} /> {t('common.loading')}</MenuItem>
                    ) : isoImages.map(iso => (
                      <MenuItem key={iso} value={iso}>{iso}</MenuItem>
                    ))}
                  </Select>
                </FormControl>
                {connId && node && <IsoUploadControls
                  connId={connId}
                  node={node}
                  storage={isoStorage}
                  storageRow={isoStorages.find(s => s.storage === isoStorage)}
                  selectedIso={isoImage}
                  onBusy={setIsoBusy}
                  onUploaded={async (filename) => { await loadIsoImages(); setIsoImage(filename) }}
                  onDeleted={async () => { setIsoImage(''); await loadIsoImages() }}
                />}
              </Box>
            )}

            {/* Option 2: Physical drive */}
            <FormControlLabel value="physical" disabled={!canEditHardware} control={<Radio />} label={
              <Typography variant="body2" sx={{ fontWeight: 500 }}>
                {t('hardware.cdrom.usePhysical')}
              </Typography>
            } />

            {/* Option 3: No media */}
            <FormControlLabel value="none" control={<Radio />} label={
              <Typography variant="body2" sx={{ fontWeight: 500 }}>
                {t('hardware.cdrom.noMedia')}
              </Typography>
            } />
          </RadioGroup>
        </DialogContent>

        <DialogActions sx={{ px: 3, pb: 2, justifyContent: 'space-between' }}>
          {canEditHardware && (
            <Button
              color="error"
              onClick={handleDelete}
              disabled={isWorking}
              startIcon={deleting ? <CircularProgress size={16} /> : <i className="ri-delete-bin-line" />}
            >
              {t('common.delete')}
            </Button>
          )}
          <Box>
            <Button onClick={onClose} disabled={isWorking} sx={{ mr: 1 }}>{t('common.cancel')}</Button>
            <Button
              variant="contained"
              onClick={handleCdromSave}
              disabled={isWorking || !(canChangeMedia || canEditHardware) || (cdromMode === 'physical' && !canEditHardware) || (cdromMode === 'iso' && (!isoStorage || !isoImage))}
            >
              {cdromSaving ? <CircularProgress size={20} /> : t('common.save')}
            </Button>
          </Box>
        </DialogActions>
      </Dialog></>
    )
  }

  // ── Unused disk Dialog ───────────────────────────────────
  if (disk.isUnused) {
    return (
      <>{deleteConfirmDialog}
      <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
        <AppDialogTitle onClose={onClose} icon={<i className="ri-hard-drive-2-line" style={{ fontSize: 24, color: 'var(--mui-palette-warning-main)' }} />}>
          {disk.id} — {t('inventory.unused')}
        </AppDialogTitle>

        <DialogContent>
          {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}

          <Box sx={{ mt: 1, mb: 2, display: 'flex', alignItems: 'baseline', gap: 1 }}>
            <Typography variant="body2" sx={{ color: 'text.secondary', flexShrink: 0 }}>{t('hardware.volume')}</Typography>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{disk.rawValue}</Typography>
          </Box>

          {heldBySnapshots && <Box sx={{ mb: 2 }}>{snapshotRefsAlert('delete')}</Box>}

          <Typography variant="body2" sx={{ fontWeight: 600, mb: 1.5 }}>
            {t('hardware.reassignTo')}
          </Typography>

          <Box sx={{ display: 'flex', gap: 2, alignItems: 'flex-start' }}>
            <FormControl fullWidth size="small">
              <InputLabel>Bus/Device</InputLabel>
              <Select value={reassignBus} onChange={(e) => setReassignBus(e.target.value as any)} label="Bus/Device">
                <MenuItem value="scsi">SCSI</MenuItem>
                <MenuItem value="virtio">VirtIO Block</MenuItem>
                <MenuItem value="sata">SATA</MenuItem>
                <MenuItem value="ide">IDE</MenuItem>
              </Select>
            </FormControl>
            <NumericTextField
              size="small"
              type="number"
              value={reassignIndex}
              onChange={setReassignIndex}
              fallback={0}
              min={0}
              max={30}
              sx={{ width: 80 }}
              slotProps={{ htmlInput: { min: 0, max: 30 } }}
            />
          </Box>
          <Typography variant="caption" sx={{ color: 'text.secondary', mt: 1, display: 'block' }}>
            → {reassignBus === 'virtio' ? 'virtio' : reassignBus}{reassignIndex}
          </Typography>
        </DialogContent>

        <DialogActions sx={{ px: 3, pb: 2, justifyContent: 'space-between' }}>
          {canEditHardware && (
            <Button
              color="error"
              onClick={handleDelete}
              disabled={isWorking || heldBySnapshots}
              startIcon={deleting ? <CircularProgress size={16} /> : <i className="ri-delete-bin-line" />}
            >
              {t('common.delete')}
            </Button>
          )}
          <Box>
            <Button onClick={onClose} disabled={isWorking} sx={{ mr: 1 }}>{t('common.cancel')}</Button>
            <Button
              variant="contained"
              onClick={handleReassign}
              disabled={isWorking}
              startIcon={reassigning ? <CircularProgress size={16} /> : <i className="ri-link" />}
            >
              {t('hardware.reassign')}
            </Button>
          </Box>
        </DialogActions>
      </Dialog></>
    )
  }

  // ── Regular disk Dialog ───────────────────────────────────
  return (
    <>{detachConfirmDialog}<Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <AppDialogTitle onClose={onClose} icon={<i className="ri-hard-drive-2-line" style={{ fontSize: 24 }} />}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span>{t('common.edit')}: {disk.id}</span>
          <Typography variant="caption" sx={{ opacity: 0.7 }}>
            {disk.size} • {disk.storage}{controller ? ` • ${controller}` : ''}
          </Typography>
        </Box>
      </AppDialogTitle>

      <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ px: 3, borderBottom: 1, borderColor: 'divider' }}>
        <Tab label="Options" />
        <Tab label="Bandwidth" />
        {canResize && <Tab value={2} label="Resize" icon={<i className="ri-expand-diagonal-line" style={{ fontSize: 16 }} />} iconPosition="start" />}
        {onMoveStorage && (tpmMoveBlocked
          ? <TooltipTab tooltip={t('hardware.tpmMoveWhileRunning')} value={3} disabled label="Move" icon={<i className="ri-folder-transfer-line" style={{ fontSize: 16 }} />} iconPosition="start" />
          : <Tab value={3} label="Move" icon={<i className="ri-folder-transfer-line" style={{ fontSize: 16 }} />} iconPosition="start" />)}
      </Tabs>

      <DialogContent>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}

        {tab === 0 && (
          <Stack spacing={2} sx={{ mt: 1 }}>
            {/* Controller of the disk (#1000), read only: moving a disk to
                another bus means detaching and attaching it again. */}
            {controller && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, pb: 1.5 }} data-testid="edit-disk-controller">
                <i className="ri-hard-drive-3-line" style={{ fontSize: 16, opacity: 0.7 }} />
                <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('inventory.diskController')}</Typography>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{controller} ({disk.id})</Typography>
              </Box>
            )}
            {/* Cache & Async IO */}
            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
              <FormControl fullWidth size="small">
                <InputLabel>Cache</InputLabel>
                <Select value={cache} onChange={(e) => setCache(e.target.value)} label="Cache">
                  <MenuItem value="none">Default (No cache)</MenuItem>
                  <MenuItem value="directsync">Direct sync</MenuItem>
                  <MenuItem value="writethrough">Write through</MenuItem>
                  <MenuItem value="writeback">Write back</MenuItem>
                  <MenuItem value="unsafe">Write back (unsafe)</MenuItem>
                </Select>
              </FormControl>
              <FormControl fullWidth size="small">
                <InputLabel>Async IO</InputLabel>
                <Select value={asyncIo} onChange={(e) => setAsyncIo(e.target.value)} label="Async IO">
                  <MenuItem value="io_uring">Default (io_uring)</MenuItem>
                  <MenuItem value="native">native</MenuItem>
                  <MenuItem value="threads">threads</MenuItem>
                </Select>
              </FormControl>
            </Box>

            {/* Checkboxes */}
            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1 }}>
              <FormControlLabel
                control={<Checkbox checked={discard} onChange={(e) => setDiscard(e.target.checked)} size="small" />}
                label="Discard"
              />
              <FormControlLabel
                control={<Checkbox checked={iothread} onChange={(e) => setIothread(e.target.checked)} size="small" />}
                label="IO thread"
              />
              <FormControlLabel
                control={<Checkbox checked={ssdEmulation} onChange={(e) => setSsdEmulation(e.target.checked)} size="small" />}
                label="SSD emulation"
              />
              <FormControlLabel
                control={<Checkbox checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} size="small" />}
                label="Read-only"
              />
              <FormControlLabel
                control={<Checkbox checked={backup} onChange={(e) => setBackup(e.target.checked)} size="small" />}
                label="Backup"
              />
              <FormControlLabel
                control={<Checkbox checked={skipReplication} onChange={(e) => setSkipReplication(e.target.checked)} size="small" />}
                label="Skip replication"
              />
            </Box>
          </Stack>
        )}

        {tab === 1 && (
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Typography variant="body2" sx={{ opacity: 0.7 }}>
              {t('hardware.bandwidthLimits')}
            </Typography>

            {selectedPolicy && (
              <Alert severity="info">
                {t('hardware.qosManagedByPolicy', { policy: selectedPolicy.name })}
              </Alert>
            )}

            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
              <TextField
                size="small"
                label="Read limit (MB/s)"
                type="number"
                value={selectedPolicy ? capValue(selectedPolicy.mbpsRd) : mbpsRd}
                onChange={(e) => setMbpsRd(e.target.value)}
                disabled={!!selectedPolicy}
              />
              <TextField
                size="small"
                label="Write limit (MB/s)"
                type="number"
                value={selectedPolicy ? capValue(selectedPolicy.mbpsWr) : mbpsWr}
                onChange={(e) => setMbpsWr(e.target.value)}
                disabled={!!selectedPolicy}
              />
            </Box>

            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
              <TextField
                size="small"
                label="Read limit (IOPS)"
                type="number"
                value={selectedPolicy ? capValue(selectedPolicy.iopsRd) : iopsRd}
                onChange={(e) => setIopsRd(e.target.value)}
                disabled={!!selectedPolicy}
              />
              <TextField
                size="small"
                label="Write limit (IOPS)"
                type="number"
                value={selectedPolicy ? capValue(selectedPolicy.iopsWr) : iopsWr}
                onChange={(e) => setIopsWr(e.target.value)}
                disabled={!!selectedPolicy}
              />
            </Box>
          </Stack>
        )}

        {/* Tab Resize */}
        {tab === 2 && canResize && (
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Alert severity="info" icon={<i className="ri-information-line" />}>
              {t.rich('hardware.resizeInfo', { size: disk.size, strong: (chunks) => <strong>{chunks}</strong> })}
            </Alert>

            <Box sx={{ display: 'flex', gap: 2, alignItems: 'flex-start' }}>
              <TextField
                fullWidth
                size="small"
                label={t('hardware.newSize')}
                type="number"
                value={newSize}
                onChange={(e) => setNewSize(e.target.value)}
                slotProps={{ htmlInput: { min: currentSizeMb / RESIZE_UNIT_MB[sizeUnit], step: 1 } }}
                helperText={newSizeMb > currentSizeMb ? t('hardware.sizeIncrease', { size: increase, unit: sizeUnit }) : t('hardware.enterLargerSize')}
                error={newSizeMb > 0 && newSizeMb <= currentSizeMb}
              />
              <FormControl size="small" sx={{ minWidth: 80 }}>
                <InputLabel>{t('hardware.unit')}</InputLabel>
                <Select value={sizeUnit} onChange={(e) => setSizeUnit(e.target.value as ResizeUnit)} label={t('hardware.unit')}>
                  <MenuItem value="M">MB</MenuItem>
                  <MenuItem value="G">GB</MenuItem>
                  <MenuItem value="T">TB</MenuItem>
                </Select>
              </FormControl>
            </Box>

            <Button
              variant="contained"
              color="primary"
              onClick={handleResize}
              disabled={isWorking || newSizeMb <= currentSizeMb}
              startIcon={resizing ? <CircularProgress size={16} /> : <i className="ri-expand-diagonal-line" />}
              fullWidth
            >
              {resizing ? t('hardware.resizing') : t('hardware.resizeTo', { size: newSize, unit: sizeUnit })}
            </Button>
          </Stack>
        )}

        {/* Tab Move Storage */}
        {tab === 3 && onMoveStorage && (
          <Stack spacing={2} sx={{ mt: 1 }}>
            {storagesLoading ? (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 2 }}>
                <CircularProgress size={20} />
                <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('common.loading')}</Typography>
              </Box>
            ) : (
              <>
                <FormControl fullWidth size="small">
                  <InputLabel>{t('inventory.targetStorage')}</InputLabel>
                  <Select
                    value={targetStorage}
                    onChange={(e) => setTargetStorage(e.target.value)}
                    label={t('inventory.targetStorage')}
                  >
                    {storages
                      .filter(s => s.storage !== disk.storage)
                      .map(s => {
                        const total = (s.total || 0)
                        const used = (s.used || 0)
                        const avail = s.avail ?? (total - used)
                        const usagePct = total > 0 ? Math.round((used / total) * 100) : 0
                        const usageColor = usagePct > 90 ? 'error' : usagePct > 75 ? 'warning' : 'primary'
                        return (
                          <MenuItem key={s.storage} value={s.storage}>
                            <Box sx={{ width: '100%' }}>
                              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.25 }}>
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                                  <i className="ri-hard-drive-2-line" style={{ fontSize: 16, opacity: 0.7 }} />
                                  <Typography variant="body2" sx={{ fontWeight: 500 }}>{storageName(s)}</Typography>
                                </Box>
                                {total > 0 && (
                                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                                    {formatBytes(avail)} free / {formatBytes(total)}
                                  </Typography>
                                )}
                              </Box>
                              {total > 0 && (
                                <LinearProgress
                                  variant="determinate"
                                  value={usagePct}
                                  color={usageColor as any}
                                  sx={{ height: 4, borderRadius: 1 }}
                                />
                              )}
                            </Box>
                          </MenuItem>
                        )
                      })}
                  </Select>
                </FormControl>

                <FormControl fullWidth size="small" disabled={!supportsMultipleFormats}>
                  <InputLabel>{t('hardware.formatOptional')}</InputLabel>
                  <Select
                    value={supportsMultipleFormats ? targetFormat : 'raw'}
                    onChange={(e) => setTargetFormat(e.target.value)}
                    label={t('hardware.formatOptional')}
                  >
                    {supportsMultipleFormats && (
                      <MenuItem value="">{t('hardware.keepCurrentFormat')}</MenuItem>
                    )}
                    {supportedFormats.map(fmt => (
                      <MenuItem key={fmt} value={fmt}>{fmt === 'raw' ? 'Raw disk image (raw)' : fmt === 'qcow2' ? 'QCOW2 (qcow2)' : 'VMware (vmdk)'}</MenuItem>
                    ))}
                  </Select>
                  {!supportsMultipleFormats && selectedTargetStorageObj && (
                    <Typography variant="caption" sx={{ color: 'text.secondary', mt: 0.5 }}>
                      {t('hardware.storageOnlyRaw', { type: selectedTargetStorageObj.type })}
                    </Typography>
                  )}
                </FormControl>

                <FormControlLabel
                  control={
                    <Checkbox
                      checked={deleteSource && !heldBySnapshots}
                      disabled={heldBySnapshots}
                      onChange={(e) => setDeleteSource(e.target.checked)}
                      size="small"
                    />
                  }
                  label={
                    <Typography variant="body2">
                      {t('hardware.deleteSourceDisk')}
                    </Typography>
                  }
                />

                {snapshotRefsAlert('move')}

                <Button
                  variant="contained"
                  color="primary"
                  onClick={handleMoveStorage}
                  disabled={isWorking || tpmMoveBlocked || !targetStorage || targetStorage === disk.storage}
                  startIcon={moving ? <CircularProgress size={16} /> : <i className="ri-folder-transfer-line" />}
                  fullWidth
                >
                  {moving ? t('hardware.moving') : t('hardware.moveTo', { storage: targetStorage || '...' })}
                </Button>
              </>
            )}
          </Stack>
        )}
      </DialogContent>

      <DialogActions sx={{ px: 3, pb: 2, justifyContent: 'space-between' }}>
        <Button
          color="warning"
          onClick={() => setConfirmDetachOpen(true)}
          disabled={isWorking}
          startIcon={deleting ? <CircularProgress size={16} /> : <i className="ri-link-unlink" />}
        >
          {t('hardware.detach')}
        </Button>
        <Box>
          <Button onClick={onClose} disabled={isWorking} sx={{ mr: 1 }}>{t('common.cancel')}</Button>
          {tab < 2 && (
            <Button variant="contained" onClick={handleSave} disabled={isWorking}>
              {saving ? <CircularProgress size={20} /> : t('common.save')}
            </Button>
          )}
        </Box>
      </DialogActions>
    </Dialog></>
  )
}
