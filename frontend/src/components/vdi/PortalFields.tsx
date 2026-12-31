'use client'

import { useId } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Checkbox, FormControlLabel, TextField, Typography } from '@mui/material'
import type { Theme } from '@mui/material/styles'

import { isValidCidr } from '@/lib/net/cidr'

import { vdiKnownError, vdiRemedyText, type VdiSubject } from './types'

/** An error by its code. One this screen does not know keeps a sentence, the code in small beside it for support. */
export function ErrorText({ code, about }: { code: string; about?: VdiSubject }) {
  const t = useTranslations('vdi')
  const known = vdiKnownError(t, code, about)
  if (known !== null) return <>{known}</>

  return <>{t('errors.generic')} <Typography component='span' variant='caption' sx={{ color: 'text.secondary' }}>{code}</Typography></>
}

/** Why the server refused, then what to do about it when there is something to do. */
export function RefusalText({ code, about }: { code: string; about?: VdiSubject }) {
  const t = useTranslations('vdi')
  const remedy = vdiRemedyText(t, code, about)
  return (
    <>
      <ErrorText code={code} about={about} />
      {remedy !== null && <Box>{remedy}</Box>}
    </>
  )
}

/** Limit of the API. */
const MAX_SOURCES = 64

type Translate = (key: string, values?: Record<string, string | number>) => string

export const splitSources = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean)

/** A bare address is the network of that address alone. */
const isSource = (value: string) => isValidCidr(value.includes('/') ? value : `${value}/32`)

/** An IPv4 network written as ::ffff:10.0.0.0/104, in any spelling: the broker sees IPv4 peers in IPv4 and would not match it. */
function isMappedNetwork(cidr: string): boolean {
  const [address, length] = cidr.split('/')
  // The URL parser writes one form of an IPv6 address.
  return length !== undefined && address.includes(':') && /^\[::ffff:[0-9a-f]+:[0-9a-f]+\]$/.test(new URL(`http://[${address}]`).hostname)
}

/** A /0: refused on a change, still accepted by the broker when stored before that rule. */
const isAnyAddress = (cidr: string) => /\/0+$/.test(cidr)

/** Why the API would refuse these sources, null when it would not. An empty list is the caller's to judge. */
export function sourcesProblem(t: Translate, sources: string[]): string | null {
  const invalid = sources.find(s => !isSource(s))
  if (invalid !== undefined) return t('portals.cidrInvalid', { value: invalid })
  const mapped = sources.find(isMappedNetwork)
  if (mapped !== undefined) return t('portals.cidrMapped', { value: mapped })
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

/** A button at work is `aria-disabled`, its clicks ignored: `disabled` would make the browser take the focus away from it. */
export const busySx = { '&[aria-disabled="true"]': { opacity: 0.6, cursor: 'default' } } as const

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

interface RdpSourcesFieldProps {
  value: string
  onChange: (value: string) => void
  problem: string | null
  /** The other enabled portals that have none: as long as there is one, nothing is limited. */
  without: string[]
  /** Another enabled portal has some: none here opens every desktop again. */
  opens: boolean
}

/** The addresses the desktops see a portal come from, one per line. None: any address may reach them. */
export function RdpSourcesField({ value, onChange, problem, without, opens }: RdpSourcesFieldProps) {
  const t = useTranslations('vdi')
  const empty = value.trim() === ''
  const warning = empty ? (opens ? t('portals.rdpSourcesOpens') : null) : without.length > 0 ? t('portals.rdpSourcesIdle', { names: without.join(', ') }) : null
  return (
    <TextField
      size='small' label={t('portals.rdpSources')} value={value} onChange={e => onChange(e.target.value)} multiline minRows={1} maxRows={5} fullWidth
      error={!!problem} helperText={problem ?? warning ?? t('portals.rdpSourcesHelp')}
      slotProps={{
        htmlInput: { spellCheck: false },
        formHelperText: { sx: [{ overflowWrap: 'anywhere' }, !problem && warning !== null && signalSx('warning')] },
      }}
    />
  )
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

export interface CheckChoice {
  id: string
  label: string
}

interface ChecksProps {
  choices: CheckChoice[]
  /** Why the choices are missing, null once they are read. */
  missing: 'loading' | 'error' | null
  value: string[]
  onChange: (ids: string[]) => void
}

interface CheckListProps extends ChecksProps {
  legend: string
  loading: string
  failed: string
  /** What it means to choose none. */
  none: string
  /** Choosing none is most often an oversight. */
  noneIsWarning?: boolean
}

/** A few choices among many, as check boxes. None is allowed, and what that means is said. */
export function CheckList({ choices, missing, value, onChange, legend, loading, failed, none, noneIsWarning = false }: CheckListProps) {
  const noteId = useId()
  // While the list loads, nothing chosen says nothing yet.
  const isNone = value.length === 0 && missing !== 'loading'
  return (
    <Box
      component='fieldset' aria-describedby={missing || isNone ? noteId : undefined}
      sx={{ border: 1, borderColor: 'divider', borderRadius: 1, px: '8px', pt: 0, pb: 1, m: 0, minWidth: 0 }}
    >
      <Typography component='legend' variant='caption' sx={{ color: 'text.secondary', px: '5px' }}>{legend}</Typography>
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
      <Box id={noteId} aria-live='polite' sx={{ px: '5px' }}>
        {missing === 'loading' && <Typography variant='caption' sx={{ display: 'block', color: 'text.secondary' }}>{loading}</Typography>}
        {missing === 'error' && <Typography variant='caption' sx={[{ display: 'block' }, signalSx('error')]}>{failed}</Typography>}
        {isNone && <Typography variant='caption' sx={[{ display: 'block' }, noneIsWarning ? signalSx('warning') : { color: 'text.secondary' }]}>{none}</Typography>}
      </Box>
    </Box>
  )
}

/** The realms a portal serves. None is allowed, and said: the realm may be created later. */
export function RealmChecks(props: ChecksProps) {
  const t = useTranslations('vdi')
  return (
    <CheckList
      {...props} legend={t('portals.realms')} loading={t('portals.realmsLoading')} failed={t('portals.realmsError')} none={t('portals.realmsNone')} noneIsWarning
    />
  )
}
