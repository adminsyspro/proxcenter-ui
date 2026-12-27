'use client'

import type { ReactNode } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, IconButton, TableCell, Tooltip, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { MetricBar, StatusChip } from '@/components/VmsTable'
import { GuestGlyph, NodeGlyph } from '@/components/ui/glyphs'
import { formatBytes } from '@/utils/format'

import { busySx, ErrorText, signalSx } from './PortalFields'
import { PREP_ERRORS, TEMPLATE_ERRORS, vdiErrorText, vdiRemedyText, type VdiDesktopRow, type VdiMachine } from './types'

// What the table of the desktops and the one of the application servers have in common.

const STATE_ICONS: Record<string, string> = {
  provisioning: 'ri-loader-4-line',
  ready: 'ri-checkbox-circle-line',
  assigned: 'ri-user-line',
  in_use: 'ri-play-circle-line',
  deleting: 'ri-delete-bin-line',
  error: 'ri-error-warning-line',
}

/** A ready server that people are kept away from, not a state of its own. */
const MAINTENANCE_ICON = 'ri-tools-line'

/** A server that is ready is shared, not free. */
const WORDS = {
  desktop: { ready: 'desktops.states.ready', rebuild: 'desktops.thenRebuild' },
  server: { ready: 'servers.ready', rebuild: 'servers.thenRecreate' },
} as const satisfies Record<VdiMachine, unknown>

/** Of a desktop being deleted: its computer cannot be removed from the domain yet. */
const LEAVE_ERRORS = ['ad_unreachable', 'ad_refused']

export const waitsForBoot = (d: VdiDesktopRow) => d.state === 'provisioning' && d.prepStep === 'boot'

/** A desktop whose VM is gone stays listed until its computer has left the domain: its state does not say why. */
export const leaving = (d: VdiDesktopRow) => (d.state === 'deleting' && LEAVE_ERRORS.includes(d.error ?? '') ? d.error : null)
const failure = (d: VdiDesktopRow) => (d.state === 'error' ? d.error : leaving(d))

type Translate = ReturnType<typeof useTranslations<'vdi'>>

// The cause and its remedy, then what to do with the desktop itself: rebuilding a
// clone of a bad template would only make the same desktop again.
const hint = (t: Translate, code: string, kind: VdiMachine) => [
  vdiRemedyText(t as any, code, kind),
  PREP_ERRORS.includes(code) && !TEMPLATE_ERRORS.includes(code) && t(WORDS[kind].rebuild),
].filter(Boolean).join(' ')

interface RowButtonProps {
  label: string
  /** For a screen reader, where several rows have the same action. */
  name?: string
  icon: string
  onClick: (e: React.MouseEvent<HTMLElement>) => void
  menu?: boolean
  /** Why it cannot be used now. It keeps the focus, so that the reason can be read from the keyboard too. */
  blocked?: string | false
  /** Its last click is not answered yet. */
  busy?: boolean
}

/** An action at the end of a row. */
export function RowButton({ label, name = label, icon, onClick, menu, blocked, busy }: RowButtonProps) {
  return (
    <Tooltip title={blocked || label} describeChild={!!blocked}>
      <IconButton
        size='small' aria-label={name} aria-haspopup={menu ? 'menu' : undefined} aria-disabled={blocked || busy ? true : undefined} sx={busySx}
        onClick={e => { if (!blocked && !busy) onClick(e) }}
      >
        <i className={icon} />
      </IconButton>
    </Tooltip>
  )
}

/** Name, node and power. */
export function MachineCells({ desktop: d }: { desktop: VdiDesktopRow }) {
  const theme = useTheme()
  const dot = theme.palette.background.paper

  return (
    <>
      <TableCell>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          <GuestGlyph status={d.power} dotBorder={dot} />
          <Typography variant='body2' noWrap>{d.name}</Typography>
          <Typography variant='body2' noWrap sx={{ color: 'text.secondary' }}>{`#${d.vmid}`}</Typography>
        </Box>
      </TableCell>
      <TableCell>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          <NodeGlyph status={d.power === 'unknown' ? undefined : 'online'} dark={theme.palette.mode === 'dark'} dotBorder={dot} />
          <Typography variant='body2' noWrap>{d.node}</Typography>
        </Box>
      </TableCell>
      <TableCell><StatusChip status={d.power} /></TableCell>
    </>
  )
}

/** A gauge of a running desktop, a dash when the figure is unknown or the desktop is off. */
function gauge(d: VdiDesktopRow, testId: string, percent: number | null, title?: string) {
  const body = d.power === 'running' && percent !== null && Number.isFinite(percent)
    ? <MetricBar value={percent} />
    : <Typography variant='body2' noWrap>-</Typography>

  return (
    <Box data-testid={testId} title={d.power === 'running' && percent !== null ? title : undefined}>{body}</Box>
  )
}

/** Processor and memory. */
export function LoadCells({ desktop: d }: { desktop: VdiDesktopRow }) {
  return (
    <>
      <TableCell>{gauge(d, `vdi-desktop-${d.id}-cpu`, d.cpu == null ? null : d.cpu * 100)}</TableCell>
      <TableCell>
        {gauge(d, `vdi-desktop-${d.id}-ram`, d.mem != null && d.maxmem ? d.mem / d.maxmem * 100 : null, d.mem != null && d.maxmem ? `${formatBytes(d.mem, 1)} / ${formatBytes(d.maxmem, 1)}` : undefined)}
      </TableCell>
    </>
  )
}

/** The state, why it failed and the step of its preparation; `children`: what else is to be said of it. */
export function StateCell({ desktop: d, kind, children }: { desktop: VdiDesktopRow; kind: VdiMachine; children?: ReactNode }) {
  const t = useTranslations('vdi')
  const failed = d.state === 'error' && d.error
  const maintenance = d.state === 'ready' && !!d.server?.maintenance
  const stateKey = () => {
    if (maintenance) return 'servers.inMaintenance'
    return d.state === 'ready' ? WORDS[kind].ready : `desktops.states.${d.state}`
  }
  const text = failed ? vdiErrorText(t as any, d.error, kind) : t(stateKey() as any)
  const code = failure(d)
  const title = code && vdiRemedyText(t as any, code, kind) !== null ? `${vdiErrorText(t as any, code, kind)}. ${hint(t, code, kind)}` : text
  const step = d.state === 'provisioning' && d.prepStep && t.has(`desktops.prepSteps.${d.prepStep}` as any) ? t(`desktops.prepSteps.${d.prepStep}` as any) : null

  return (
    <TableCell data-testid={`vdi-desktop-${d.id}-state`}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, color: d.state === 'error' ? 'error.main' : 'text.primary' }}>
        <i className={maintenance ? MAINTENANCE_ICON : STATE_ICONS[d.state] ?? 'ri-question-line'} style={{ fontSize: 16, flexShrink: 0 }} />
        <Tooltip title={title}>
          {/* Read in full: why it failed can be long, and so can a state in French. */}
          <Typography variant='body2' sx={{ color: 'inherit', minWidth: 0, overflowWrap: 'anywhere' }}>
            {failed ? <ErrorText code={d.error!} about={kind} /> : text}
          </Typography>
        </Tooltip>
      </Box>
      {leaving(d) && <Typography variant='caption' sx={[{ display: 'block', lineHeight: 1.3 }, signalSx('warning')]}>{vdiErrorText(t as any, leaving(d), kind)}</Typography>}
      {step && <Typography variant='caption' sx={{ display: 'block', color: 'text.secondary', lineHeight: 1.3 }}>{step}</Typography>}
      {children}
    </TableCell>
  )
}

/** Said once per error under the table: a cell is too narrow for what to do. */
export function Remedies({ desktops, kind }: { desktops: VdiDesktopRow[]; kind: VdiMachine }) {
  const t = useTranslations('vdi')
  const codes = [...new Set(desktops.flatMap(d => failure(d) ?? []))].filter(code => vdiRemedyText(t as any, code, kind) !== null)

  return codes.map(code => (
    <Alert key={code} severity='warning' sx={{ mt: 1.5 }} data-testid={`vdi-remedy-${code}`}>
      <Typography variant='body2' sx={{ fontWeight: 600 }}>{vdiErrorText(t as any, code, kind)}</Typography>
      <Typography variant='body2'>{hint(t, code, kind)}</Typography>
    </Alert>
  ))
}
