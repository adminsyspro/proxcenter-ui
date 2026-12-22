'use client'
import { Box, MenuItem, Select, TextField, Typography } from '@mui/material'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { FormRow, LABEL_WIDTH } from '../../registries/FormRow'

/** The line under a control: what is wrong with it, or what it is for. Level with the control, not the label. */
export function Hint({ text, error, indent = true }: { text?: string | null; error?: boolean; indent?: boolean }) {
  if (!text) return null
  return (
    <Typography variant='caption' component='div' sx={{ color: error ? 'error.main' : 'text.secondary', ...(indent ? { pl: `${LABEL_WIDTH}px`, ml: 2, mt: 0.25 } : { mt: 0.25 }) }}>
      {text}
    </Typography>
  )
}

interface RowProps {
  icon?: string; label: string; error?: string | null; help?: string | null
  /** What the control is, in full, when the label shown is short because a heading above it says the rest. */
  ariaLabel?: string
}

/** One text setting on its line. */
export function TextRow({ icon, label, ariaLabel, error, help, value, onChange, disabled, placeholder, type, maxLength, width, autoFocus }: RowProps & {
  value: string; onChange: (v: string) => void; disabled?: boolean; placeholder?: string; type?: string; maxLength?: number; width?: number; autoFocus?: boolean
}) {
  return (
    <Box>
      <FormRow icon={icon} label={label}>
        <TextField
          size='small' fullWidth={!width} sx={width ? { width } : undefined} value={value} onChange={e => onChange(e.target.value)} disabled={disabled}
          placeholder={placeholder} type={type} error={!!error} autoFocus={autoFocus} autoComplete='off'
          slotProps={{ htmlInput: { 'aria-label': ariaLabel ?? label, ...(maxLength ? { maxLength } : {}) } }}
        />
      </FormRow>
      <Hint text={error ?? help} error={!!error} />
    </Box>
  )
}

export interface Choice { value: string; label: string }

/** A value that is not among the choices (typed in the YAML, or its object is gone) stays selectable as it is. */
export function withCurrent(choices: Choice[], value: string): Choice[] {
  return !value || choices.some(c => c.value === value) ? choices : [...choices, { value, label: value }]
}

/** A small Select with its aria-label, the height of the fields next to it. */
export function SmallSelect({ label, value, onChange, choices, disabled, error, width, empty }: {
  label: string; value: string; onChange: (v: string) => void; choices: Choice[]; disabled?: boolean; error?: boolean; width?: number
  /** The entry for "none", shown for the empty value. */
  empty?: string
}) {
  return (
    <Select
      size='small' fullWidth={!width} displayEmpty value={value} onChange={e => onChange(String(e.target.value))} disabled={disabled} error={error}
      sx={{ ...SMALL_SELECT_SX, ...(width ? { width } : {}) }} inputProps={{ 'aria-label': label }}
    >
      {empty !== undefined && <MenuItem value=''>{empty}</MenuItem>}
      {choices.map(c => <MenuItem key={c.value} value={c.value}>{c.label}</MenuItem>)}
    </Select>
  )
}

/** One choice among a list on its line. */
export function SelectRow({ icon, label, ariaLabel, error, help, ...select }: RowProps & Omit<Parameters<typeof SmallSelect>[0], 'label' | 'error'>) {
  return (
    <Box>
      <FormRow icon={icon} label={label}>
        <SmallSelect label={ariaLabel ?? label} error={!!error} {...select} />
      </FormRow>
      <Hint text={error ?? help} error={!!error} />
    </Box>
  )
}

/** The panel of a tab: its rows, one under the other. */
export function TabPanel({ children, testId }: { children: React.ReactNode; testId: string }) {
  return <Box data-testid={testId} sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, pt: 2 }}>{children}</Box>
}
