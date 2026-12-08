'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { Autocomplete, FormControl, InputLabel, MenuItem, Select, Stack, TextField } from '@mui/material'

import { isValidCustomFile, type CustomFileSlot } from '@/lib/templates/cloudInitCustomFile'

// A small Select is taller than a small TextField; this aligns them.
const SMALL_SELECT_SX = { '& .MuiInputBase-input.MuiSelect-select': { minHeight: '1.4375em', lineHeight: '1.4375em' } }

interface CustomCloudInitFileFieldProps {
  file: string
  slot: CustomFileSlot
  onChange: (file: string, slot: CustomFileSlot) => void
  /**
   * The snippets found on the target node, when one is known (deployment).
   * Null in a blueprint, which is not tied to a cluster: the file is typed.
   */
  available?: string[] | null
  loading?: boolean
}

/**
 * Custom cloud-init file of a blueprint or a deployment (roadmap#289): a
 * snippet the administrator placed on a storage, never written by ProxCenter.
 */
export default function CustomCloudInitFileField({ file, slot, onChange, available = null, loading = false }: CustomCloudInitFileFieldProps) {
  const t = useTranslations('templates.customCloudInitFile')
  const slotLabelId = useId()
  const value = file.trim()
  const invalid = value !== '' && !isValidCustomFile(value)
  const missing = !invalid && value !== '' && available !== null && !loading && !available.includes(value)

  let helper = t('help')
  if (invalid) helper = t('invalid')
  else if (missing) helper = t('missingOnNode')
  else if (available !== null && !loading && available.length === 0 && value === '') helper = t('noneOnNode')

  return (
    <Stack spacing={1.5}>
      <Autocomplete
        freeSolo
        options={available ?? []}
        loading={loading}
        value={file}
        inputValue={file}
        onInputChange={(_, v) => onChange(v, slot)}
        onChange={(_, v) => onChange(typeof v === 'string' ? v : '', slot)}
        renderInput={params => (
          <TextField
            {...params}
            size="small"
            label={t('file')}
            placeholder="local:snippets/base.yaml"
            error={invalid || missing}
            helperText={helper}
          />
        )}
      />
      <FormControl size="small" fullWidth disabled={value === ''}>
        <InputLabel id={slotLabelId}>{t('slot')}</InputLabel>
        <Select
          labelId={slotLabelId}
          label={t('slot')}
          value={slot}
          onChange={e => onChange(file, e.target.value as CustomFileSlot)}
          sx={SMALL_SELECT_SX}
        >
          <MenuItem value="vendor">{t('slotVendor')}</MenuItem>
          <MenuItem value="user">{t('slotUser')}</MenuItem>
        </Select>
      </FormControl>
    </Stack>
  )
}
