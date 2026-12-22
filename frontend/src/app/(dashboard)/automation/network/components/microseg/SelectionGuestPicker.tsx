'use client'

import { useMemo } from 'react'
import { Autocomplete, Box, Chip, TextField } from '@mui/material'
import { useTranslations } from 'next-intl'

import { StatusIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'
import { clusterGuestId } from '@/lib/microseg/pendingChanges'
import type { SelectionGuest } from '@/lib/microseg/types'

import ClusterChip from './ClusterChip'
import { useGroupGuests } from './useGroupGuests'
import { ONE_LINE_SX } from './dialogParts'
import { byGuestName, guestId, type PolicyGuest } from './zoneModel'

type Props = {
  /** The connection of a pick whose `connection_id` is empty: the policy's first connection (`legacyConnection`). */
  connectionId: string
  /** The clusters sharing the policy, whose guests are offered. */
  clusterIds: string[]
  clusterName?: (id: string) => string
  value: SelectionGuest[]
  onChange: (next: SelectionGuest[]) => void
  disabled?: boolean
  label: string
  placeholder: string
}

const keyOf = (g: SelectionGuest, connectionId: string) => clusterGuestId(g.connection_id || connectionId, g.type, g.vmid)

/**
 * The guests picked by hand in a group, from the guests of every cluster of the policy (the listing the assignment of
 * guests to a zone uses), each with its status icon and, on a shared policy, its cluster. A pick the inventory no longer
 * lists stays, under the name it was saved with.
 */
export default function SelectionGuestPicker({ connectionId, clusterIds, clusterName, value, onChange, disabled = false, label, placeholder }: Readonly<Props>) {
  const t = useTranslations('microsegPilot.groups.dialog')
  const { guests, status } = useGroupGuests(clusterIds)
  const shared = clusterIds.length > 1
  const byKey = useMemo(() => new Map(guests.map(g => [guestId(g), g])), [guests])
  const options = useMemo(
    () => [...guests].sort(byGuestName).map((g): SelectionGuest => ({ connection_id: g.connectionId, type: g.type, vmid: g.vmid, name: g.name })),
    [guests],
  )
  const clusterOf = (g: SelectionGuest) => clusterName?.(g.connection_id || connectionId) ?? (g.connection_id || connectionId)
  const describe = (g: SelectionGuest): PolicyGuest | undefined => byKey.get(keyOf(g, connectionId))

  return (
    <Autocomplete
      multiple
      size='small'
      fullWidth
      disableCloseOnSelect
      disabled={disabled}
      loading={status === 'loading'}
      loadingText={t('guestsLoading')}
      noOptionsText={status === 'error' ? t('guestsFailed') : t('guestsNone')}
      options={options}
      value={value}
      limitTags={3}
      getLimitTagsText={more => t('guestsMore', { count: more })}
      isOptionEqualToValue={(a, b) => keyOf(a, connectionId) === keyOf(b, connectionId)}
      // Keyed by guest, never by name: clones often share a name, and a repeated key mixes up the listed options.
      getOptionKey={g => keyOf(g, connectionId)}
      getOptionLabel={g => g.name || `${g.type}/${g.vmid}`}
      onChange={(_e, next) => onChange(next)}
      renderValue={(picked, getItemProps) => picked.map((g, index) => {
        const { key, ...rest } = getItemProps({ index })
        const guest = describe(g)
        return (
          <Chip
            key={key}
            {...rest}
            size='small'
            variant='outlined'
            icon={<Box component='span' sx={{ display: 'inline-flex' }}><StatusIcon type='vm' vmType={g.type} status={guest?.status} /></Box>}
            label={shared ? `${g.name || g.vmid} · ${clusterOf(g)}` : g.name || String(g.vmid)}
          />
        )
      })}
      renderOption={(props, g) => {
        const { key, ...rest } = props as typeof props & { key: string }
        const guest = describe(g)
        return (
          <li key={key} {...rest}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, width: '100%' }}>
              <StatusIcon type='vm' vmType={g.type} status={guest?.status} />
              {shared && <ClusterChip connectionId={g.connection_id} name={clusterOf(g)} compact />}
              <Box component='span' sx={{ ...ONE_LINE_SX, flex: '0 1 auto', minWidth: 0 }}>{g.name}</Box>
              <Box component='span' sx={{ ...ONE_LINE_SX, flex: '1 1 0', minWidth: 0, color: 'text.secondary' }}>{`${g.vmid}${guest?.node ? ` · ${guest.node}` : ''}`}</Box>
            </Box>
          </li>
        )
      }}
      renderInput={params => <TextField {...params} placeholder={value.length === 0 ? placeholder : undefined} slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, 'aria-label': label } }} />}
    />
  )
}
