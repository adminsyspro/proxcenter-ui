'use client'

import { useEffect, useMemo, useState } from 'react'

import { Autocomplete, Chip, Stack, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { filterTagInput, sanitizeTag } from '@/app/(dashboard)/infrastructure/inventory/helpers'
import GuestBatchDialog, { type GuestBatchTarget } from '@/components/GuestBatchDialog'
import { useTagColors } from '@/contexts/TagColorContext'
import type { GuestTagsWritten } from '@/hooks/useWrittenGuestTags'
import { addableTags, removableTags, runBulkGuestTags } from '@/lib/inventory/bulkGuestTags'
import { canCreateTagWith, fetchTagAccess, isReservedZoneTag, isTagReadOnly, type TagAccess } from '@/lib/proxmox/tagAccessClient'

// Tags added to and removed from a hand-picked set of guests (ui#1630). The
// other tags of each guest are left alone: the config route applies the change
// to the tags the guest has in Proxmox at that moment.

export type BulkTagsTarget = GuestBatchTarget & { tags?: string[] }

/** The datacenter User Tag Access of each cluster of the selection; null until all have answered. */
function useSelectionTagAccess(connIds: readonly string[]): Record<string, TagAccess | null> | null {
  const [access, setAccess] = useState<Record<string, TagAccess | null> | null>(null)

  useEffect(() => {
    let alive = true

    void Promise.all(connIds.map(async id => [id, await fetchTagAccess(id)] as const))
      .then(entries => { if (alive) setAccess(Object.fromEntries(entries)) })

    return () => { alive = false }
  }, [connIds])

  return access
}

function TagsField({ label, help, disabled, options, optionLabel, value, onChange, connId, freeSolo = false, typed }: Readonly<{
  label: string
  help?: string
  disabled: boolean
  options: string[]
  optionLabel?: (tag: string) => string
  value: string[]
  onChange: (tags: string[]) => void
  connId: string
  /** Whether a tag that is not in the list may be typed. */
  freeSolo?: boolean
  /** The text being typed, when the caller reads it. */
  typed?: { value: string; onChange: (text: string) => void }
}>) {
  const { getColor } = useTagColors(connId)

  return (
    <Autocomplete
      multiple
      freeSolo={freeSolo}
      size="small"
      filterSelectedOptions
      disabled={disabled}
      options={options}
      value={value}
      onChange={(_e, next) => onChange(next)}
      {...(typed ? { inputValue: typed.value, onInputChange: (_e: unknown, next: string) => typed.onChange(next) } : {})}
      renderOption={({ key, ...props }, tag) => <li key={key} {...props}>{optionLabel ? optionLabel(tag) : tag}</li>}
      renderValue={(tags, getItemProps) => tags.map((tag, index) => {
        const { key, ...itemProps } = getItemProps({ index })
        const { bg, fg } = getColor(tag)

        return (
          <Chip
            key={key}
            size="small"
            label={tag}
            {...itemProps}
            sx={{ height: 22, bgcolor: bg, color: fg, '& .MuiChip-label': { fontSize: 11, fontWeight: 600 }, '& .MuiChip-deleteIcon': { fontSize: 14, color: `${fg}aa`, '&:hover': { color: fg } } }}
          />
        )
      })}
      renderInput={params => <TextField {...params} label={label} helperText={help} />}
    />
  )
}

export default function BulkTagsDialog({ guests, onTagsWritten, onClose }: Readonly<{
  guests: BulkTagsTarget[]
  /** The tags a guest has after its write, for the lists on screen. */
  onTagsWritten?: GuestTagsWritten
  onClose: () => void
}>) {
  const t = useTranslations()
  const connIds = useMemo(() => [...new Set(guests.map(g => g.connId))], [guests])
  const hosts = useMemo(() => new Set(guests.map(g => `${g.connId}\u0000${g.node}`)).size, [guests])
  const access = useSelectionTagAccess(connIds)
  const [add, setAdd] = useState<string[]>([])
  const [remove, setRemove] = useState<string[]>([])
  const [typed, setTyped] = useState('')

  const policies = connIds.map(id => access?.[id])
  const canCreate = policies.every(canCreateTagWith)
  // Proxmox lowercases the tags of the clusters that are not case-sensitive.
  const keepCase = policies.some(policy => policy?.caseSensitive)
  const readOnly = policies.some(isTagReadOnly)
  const addable = useMemo(() => addableTags(connIds, access ?? {}), [connIds, access])
  const removable = useMemo(() => removableTags(guests, access ?? {}), [guests, access])
  const countOf = new Map(removable.map(({ tag, count }) => [tag, count]))

  const normalize = (tags: string[]) => [...new Set(tags.map(tag => (addable.includes(tag) ? tag : sanitizeTag(tag, keepCase))).filter(Boolean))]
  // A tag still in the field counts: no need to press Enter before applying.
  const toAdd = canCreate ? normalize([...add, typed]) : add
  const toRemove = remove.filter(tag => !toAdd.includes(tag))

  const reserved = toAdd.some(tag => policies.some(policy => isReservedZoneTag(policy, tag)))

  let addHelp: string | undefined
  if (readOnly) addHelp = t('inventory.tagAccessReadOnly')
  else if (reserved) addHelp = t('inventory.tagAccessZone')
  else if (!canCreate) addHelp = t('inventory.tagAccessNoNewTags')

  return (
    <GuestBatchDialog
      testId="bulk-tags"
      guests={guests}
      look={{ icon: 'ri-price-tag-3-line', color: 'primary' }}
      title={t('bulkTags.title', { count: guests.length })}
      description={t('bulkTags.running')}
      confirmLabel={t('common.apply')}
      confirmDisabled={!access || readOnly || reserved || (toAdd.length === 0 && toRemove.length === 0)}
      run={options => runBulkGuestTags(guests, { add: toAdd, remove: toRemove }, {
        ...options,
        access: access ?? {},
        onTags: (guest, tags) => onTagsWritten?.(guest.connId, String(guest.vmid), tags),
      })}
      onClose={onClose}
    >
      <Stack spacing={3.5}>
        <Typography variant="body2">{t('bulkPower.scope', { count: guests.length, hosts })} {t('bulkTags.kept')}</Typography>
        <TagsField
          label={t('bulkTags.add')}
          help={addHelp}
          disabled={!access || readOnly}
          options={addable}
          value={add}
          onChange={tags => setAdd(normalize(tags))}
          connId={connIds[0]}
          freeSolo={canCreate}
          typed={{ value: typed, onChange: text => setTyped(filterTagInput(text, keepCase)) }}
        />
        <TagsField
          label={t('bulkTags.remove')}
          help={access && !readOnly && removable.length === 0 ? t('bulkTags.nothingToRemove') : undefined}
          disabled={!access || readOnly || removable.length === 0}
          options={removable.map(({ tag }) => tag).filter(tag => !toAdd.includes(tag))}
          optionLabel={tag => `${tag} (${countOf.get(tag) ?? 0})`}
          value={toRemove}
          onChange={setRemove}
          connId={connIds[0]}
        />
      </Stack>
    </GuestBatchDialog>
  )
}
