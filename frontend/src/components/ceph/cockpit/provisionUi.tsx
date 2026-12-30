'use client'

import { useId, type ReactNode } from 'react'
import { Box, MenuItem, TextField, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { useFormatter } from 'next-intl'

import { NodeGlyph } from '@/components/ui/glyphs'
import type { FreeDisk } from '@/lib/ceph/freeDisks'
import { binaryUnit } from '@/lib/ceph/overview'

/*
   Building blocks of the Ceph provisioning dialogs (ui#1450): one setting per
   line, its label on the left and its control on the right, every control of
   a dialog starting on the same vertical line.
*/

/** A small MUI Select is 38 px high where a small input is 35.9 px: this aligns them. */
export const SMALL_SELECT_SX = { '& .MuiInputBase-input.MuiSelect-select': { minHeight: '1.4375em', lineHeight: '1.4375em' } }

export const FORM_LABEL_COLUMN = 190

export function FormRow({ label, htmlFor, labelId, children, testId }: Readonly<{
  label: ReactNode
  htmlFor?: string
  labelId?: string
  children: ReactNode
  testId?: string
}>) {
  return (
    <Box data-testid={testId} sx={{ display: 'grid', gridTemplateColumns: `${FORM_LABEL_COLUMN}px minmax(0, 1fr)`, alignItems: 'center', columnGap: 2, minHeight: 40 }}>
      <Typography component='label' id={labelId} htmlFor={htmlFor} variant='body2' sx={{ color: 'text.secondary' }} noWrap>
        {label}
      </Typography>
      <Box sx={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: 1 }}>{children}</Box>
    </Box>
  )
}

/** A number field on one form line. */
/**
 * What a number field keeps of what is typed: the digits, and one dot (a comma
 * read as one) when it takes decimals. A text field, as Firefox lets letters
 * into an <input type=number> and reads them as an empty value it cannot clear.
 */
export function numberText(raw: string, decimal: boolean): string {
  const kept = raw.replace(',', '.').replace(decimal ? /[^\d.]/g : /\D/g, '')
  const dot = kept.indexOf('.')
  return dot < 0 ? kept : kept.slice(0, dot + 1) + kept.slice(dot + 1).replaceAll('.', '')
}

/** The value one step up or down, within the bounds; an empty or unreadable value starts at the minimum. */
function steppedNumber(value: string, dir: 1 | -1, { min, max, step = 1 }: { min?: number; max?: number; step?: number }): string {
  const current = value === '' ? Number.NaN : Number(value)
  let next = Number.isNaN(current) ? (min ?? 0) : current + dir * step
  if (min !== undefined) next = Math.max(min, next)
  if (max !== undefined) next = Math.min(max, next)
  const decimals = String(step).split('.')[1]?.length ?? 0
  return String(Number(next.toFixed(decimals)))
}

export function NumberRow({ label, value, onChange, min, max, step, disabled, width = 120, suffix }: Readonly<{
  label: string
  value: string
  onChange: (value: string) => void
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  width?: number
  suffix?: ReactNode
}>) {
  const id = useId()
  const decimal = step !== undefined && !Number.isInteger(step)
  return (
    <FormRow label={label} htmlFor={id}>
      <TextField
        id={id}
        size='small'
        value={value}
        disabled={disabled}
        onChange={e => onChange(numberText(e.target.value, decimal))}
        onKeyDown={e => {
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
          e.preventDefault()
          const next = steppedNumber(value, e.key === 'ArrowUp' ? 1 : -1, { min, max, step })
          if (next !== value) onChange(next)
        }}
        slotProps={{ htmlInput: { inputMode: decimal ? 'decimal' : 'numeric' } }}
        sx={{ width }}
      />
      {suffix}
    </FormRow>
  )
}

/** A select on one form line, labelled by the line's label. */
export function SelectRow<T extends string>({ label, value, options, onChange, disabled, width = 240 }: Readonly<{
  label: string
  value: T
  /** `icon` goes before the label, in the list and in the field. */
  options: { value: T; label: string; icon?: ReactNode }[]
  onChange: (value: T) => void
  disabled?: boolean
  width?: number
}>) {
  const labelId = useId()
  return (
    <FormRow label={label} labelId={labelId}>
      <TextField
        select
        size='small'
        value={value}
        disabled={disabled}
        onChange={e => onChange(e.target.value as T)}
        slotProps={{ select: { labelId, SelectDisplayProps: { 'aria-labelledby': labelId } as object } }}
        sx={{ width, ...SMALL_SELECT_SX }}
      >
        {options.map(o => (
          <MenuItem key={o.value} value={o.value}>
            {o.icon ? <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}>{o.icon}{o.label}</Box> : o.label}
          </MenuItem>
        ))}
      </TextField>
    </FormRow>
  )
}

/** "/dev/sdb · 32 GiB · MODEL": how a disk reads in a list or a select. */
export function useDiskText() {
  const format = useFormatter()
  return (d: FreeDisk) => {
    const unit = binaryUnit(d.sizeBytes)
    const size = `${format.number(d.sizeBytes / unit.divisor, { maximumFractionDigits: 1 })} ${unit.unit}`
    return `${d.devpath} · ${size}${d.model ? ` · ${d.model}` : ''}`
  }
}

/** A Proxmox VE node or cluster: the product's glyph (Proxmox logo) with its state pip, as everywhere else in ProxCenter. */
export function PveGlyph({ status }: Readonly<{ status: 'online' | 'offline' | 'unknown' }>) {
  const theme = useTheme()
  return <NodeGlyph status={status} dark={theme.palette.mode === 'dark'} dotBorder={theme.palette.background.paper} size={17} testId='node-glyph' />
}

/** The head of a wizard step: what the step does, in a title and one line. */
export function StepIntro({ title, children }: Readonly<{ title: string; children?: ReactNode }>) {
  return (
    <Box>
      <Typography component='h3' variant='subtitle1' sx={{ color: 'text.primary', fontWeight: 700, lineHeight: 1.4 }}>{title}</Typography>
      {children && <Typography variant='body2' sx={{ color: 'text.secondary', mt: 0.25 }}>{children}</Typography>}
    </Box>
  )
}

/** The settings of a step, grouped on one surface apart from the lists. */
export function SettingsCard({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.paper', px: 2, py: 1, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      {children}
    </Box>
  )
}
