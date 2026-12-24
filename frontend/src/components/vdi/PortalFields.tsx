'use client'

import { useId } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Checkbox, FormControlLabel, TextField, Typography } from '@mui/material'
import type { Theme } from '@mui/material/styles'

import { isValidCidr } from '@/lib/net/cidr'

/** Limit of the API. */
const MAX_SOURCES = 64

type Translate = (key: string, values?: Record<string, string | number>) => string

export const splitSources = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean)

/** A bare address is the network of that address alone. */
const isSource = (value: string) => isValidCidr(value.includes('/') ? value : `${value}/32`)

/** A /0: refused on a change, still accepted by the broker when stored before that rule. */
const isAnyAddress = (cidr: string) => /\/0+$/.test(cidr)

/** Why the API would refuse these sources, null when it would not. An empty list is the caller's to judge. */
export function sourcesProblem(t: Translate, sources: string[]): string | null {
  const invalid = sources.find(s => !isSource(s))
  if (invalid !== undefined) return t('portals.cidrInvalid', { value: invalid })
  const any = sources.find(isAnyAddress)
  if (any !== undefined) return t('portals.cidrAny', { value: any })
  return sources.length > MAX_SOURCES ? t('portals.cidrsLimit', { max: MAX_SOURCES }) : null
}

/** What is wrong with the stored sources of a portal, null when nothing is. */
export function storedSourcesNote(t: Translate, sources: string[]): { kind: 'error' | 'warning'; text: string } | null {
  if (sources.length === 0) return { kind: 'error', text: t('portals.noSource') }
  return sources.some(isAnyAddress) ? { kind: 'warning', text: t('portals.allAddresses') } : null
}

/** Text in an error or warning colour, readable on a light and on a dark background. */
export const signalSx = (kind: 'error' | 'warning') => (theme: Theme) => ({
  color: `${kind}.dark`,
  ...theme.applyStyles('dark', { color: `${kind}.light` }),
})

interface SourcesFieldProps {
  value: string
  onChange: (value: string) => void
  /** What is wrong with the value, shown instead of the help. */
  problem: string | null
  /** Set on a value that may not stay as it is, though `problem` has nothing to say. */
  error?: boolean
  /** About the stored sources, as long as they are not changed. */
  note?: { kind: 'error' | 'warning'; text: string } | null
}

/** The addresses a portal may call from, one per line. */
export function SourcesField({ value, onChange, problem, error = false, note = null }: SourcesFieldProps) {
  const t = useTranslations('vdi')
  return (
    <TextField
      size='small' label={t('portals.cidrs')} value={value} onChange={e => onChange(e.target.value)} multiline minRows={2} maxRows={5} fullWidth
      error={!!problem || error || note?.kind === 'error'} helperText={problem ?? note?.text ?? t('portals.cidrsHelp')}
      slotProps={{
        htmlInput: { spellCheck: false },
        formHelperText: { sx: [{ overflowWrap: 'anywhere' }, !problem && note?.kind === 'warning' && signalSx('warning')] },
      }}
    />
  )
}

export interface RealmChoice {
  id: string
  label: string
}

interface RealmChecksProps {
  choices: RealmChoice[]
  value: string[]
  onChange: (ids: string[]) => void
}

/** The realms a portal serves, as check boxes. None is allowed, and said: the realm may be created later. */
export function RealmChecks({ choices, value, onChange }: RealmChecksProps) {
  const t = useTranslations('vdi')
  const noteId = useId()
  const none = value.length === 0
  return (
    <Box
      component='fieldset' aria-describedby={none ? noteId : undefined}
      sx={{ border: 1, borderColor: 'divider', borderRadius: 1, px: '8px', pt: 0, pb: 1, m: 0, minWidth: 0 }}
    >
      <Typography component='legend' variant='caption' sx={{ color: 'text.secondary', px: '5px' }}>{t('portals.realms')}</Typography>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', columnGap: 1, maxHeight: 200, overflowY: 'auto' }}>
        {choices.map(r => (
          <FormControlLabel
            key={r.id}
            // No negative margin: the scrolling box would cut the check box.
            sx={{ minWidth: 0, mx: 0 }}
            control={<Checkbox size='small' checked={value.includes(r.id)} onChange={e => onChange(e.target.checked ? [...value, r.id] : value.filter(id => id !== r.id))} />}
            label={<Typography variant='body2' noWrap title={r.label}>{r.label}</Typography>}
            slotProps={{ typography: { sx: { minWidth: 0 } } }}
          />
        ))}
      </Box>
      {none && <Typography id={noteId} variant='caption' sx={[{ display: 'block', px: '5px' }, signalSx('warning')]}>{t('portals.realmsNone')}</Typography>}
    </Box>
  )
}
