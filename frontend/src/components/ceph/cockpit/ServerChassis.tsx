'use client'

import type { ReactNode } from 'react'

import { Box, Tooltip } from '@mui/material'
import type { Theme } from '@mui/material/styles'
import { useTranslations } from 'next-intl'

import { fillTone, osdCell, type OsdIssue, type Ratios } from '@/lib/ceph/hostMap'
import type { CephOsd } from '@/lib/ceph/types'

import OsdSummary from './OsdSummary'
import { TABULAR, usePercent } from './ui'

/*
   A server drawn as the front of a rack unit: two ears with their screws, the network sockets on the left
   one and the power light on the right one, the drives in their caddies and a grille on what is left. The
   grille stands for no slot: nobody knows how many bays the machine has.
*/

/** Width of the left ear, which holds the sockets. */
export const EAR = 24
const EAR_RIGHT = 16
const SOCKET = { width: 14, height: 11 }

/** Metal, its edge, the recess of the drives and the caddies: light then dark theme. */
const METAL = { metal: ['#E9EDF2', '#2D2D40'], edge: ['#B4BECB', '#4A4A62'], recess: ['#C9D1DB', '#14141E'], caddy: ['#FBFCFD', '#38384E'] } as const
const pick = (i: 0 | 1) => Object.fromEntries(Object.entries(METAL).map(([k, v]) => [`--srv-${k}`, v[i]]))
export const chassisVars = (theme: Theme) => ({ ...pick(0), ...theme.applyStyles('dark', pick(1)) })

function Screw({ at }: Readonly<{ at: 'top' | 'bottom' }>) {
  return (
    <Box
      component='span'
      sx={{ position: 'absolute', left: '50%', [at]: 6, width: 7, height: 7, ml: '-3.5px', borderRadius: '50%', border: '1px solid var(--srv-edge)', background: 'linear-gradient(135deg, transparent 42%, var(--srv-edge) 42% 58%, transparent 58%)' }}
    />
  )
}

/** A network socket at `y` on the left ear, its centre on the cable. */
export function Socket({ left, y, color, on }: Readonly<{ left: number; y: number; color: string; on: boolean }>) {
  return (
    <Box
      component='span'
      sx={{ position: 'absolute', zIndex: 3, ...SOCKET, borderRadius: '2px', border: '2px solid', bgcolor: 'var(--srv-recess)' }}
      style={{ left: left + (EAR - SOCKET.width) / 2, top: y - SOCKET.height / 2, borderColor: color, ...(on && { backgroundColor: color }) }}
    >
      {/* The notch of an RJ45 socket. */}
      <Box component='span' sx={{ position: 'absolute', left: '50%', bottom: -2, width: 4, height: 3, ml: '-2px', bgcolor: 'var(--srv-metal)' }} />
    </Box>
  )
}

const LED = { low: 'success.main', mid: 'success.main', nearfull: 'warning.main', full: 'error.main' } as const
const FILL = { low: 'text.primary', mid: 'text.primary', nearfull: 'warning.main', full: 'error.main' } as const

/** Ceph takes some seconds to see that a server is off: until then its drives are up, but no light is on. */
function ledColor(down: boolean, off: boolean, tone: keyof typeof LED): string {
  if (down) return 'error.main'

  return off ? 'text.disabled' : LED[tone]
}

/** An OSD as a drive in its caddy: its latch, its number, its fill from the bottom and its light. */
export function OsdDrive({ osd, ratios, flags, issues, small, off, onOpen }: Readonly<{ osd: CephOsd; ratios: Ratios; flags: string[]; issues: OsdIssue[]; small: boolean; off: boolean; onOpen: (id: number) => void }>) {
  const t = useTranslations('cephCockpit')
  const percent = usePercent()
  const cell = osdCell(osd, flags)
  const tone = fillTone(cell.fillRatio, ratios)
  const label = [
    osd.name || `osd.${osd.id}`,
    cell.down ? t('overview.hostMap.down') : t('overview.hostMap.fill', { pct: percent(cell.fillRatio) }),
    ...(cell.out ? [t('overview.hostMap.out')] : []),
    ...issues.map(i => i.code),
    ...flags,
  ].join(t('ui.listSeparator'))

  return (
    <Tooltip title={<OsdSummary osd={osd} flags={flags} issues={issues} off={off} />} disableInteractive enterDelay={120} placement='top'>
      <Box
        component='button'
        type='button'
        data-testid='server-osd'
        data-osd={osd.id}
        data-down={cell.down ? 'true' : 'false'}
        aria-label={label}
        onClick={() => onOpen(osd.id)}
        sx={{
          position: 'relative', overflow: 'hidden', flex: 'none', p: 0, cursor: 'pointer', font: 'inherit', borderRadius: '2px',
          width: small ? 13 : 24, height: small ? 30 : 46, bgcolor: 'var(--srv-caddy)', border: '1px solid',
          borderColor: cell.down ? 'error.main' : 'var(--srv-edge)', color: cell.down ? 'error.main' : 'text.primary', opacity: cell.out ? 0.5 : 1,
          '&:hover, &:focus-visible': { borderColor: 'primary.main', outline: '1px solid', outlineColor: 'primary.main' },
        }}
      >
        {!cell.down && <Box component='span' data-testid='server-osd-fill' sx={{ position: 'absolute', left: 0, right: 0, bottom: 0, bgcolor: FILL[tone], opacity: tone === 'low' || tone === 'mid' ? 0.16 : 0.45 }} style={{ height: `${cell.fillRatio * 100}%` }} />}
        <Box component='span' sx={{ position: 'absolute', top: 3, left: small ? 2 : 4, right: small ? 2 : 4, height: small ? 2 : 4, borderRadius: '1px', border: '1px solid var(--srv-edge)' }} />
        {!small && <Box component='span' sx={{ position: 'absolute', left: 0, right: 0, top: 14, textAlign: 'center', fontSize: osd.id > 999 ? 8.5 : 11, lineHeight: '16px', fontWeight: 600, ...TABULAR }}>{osd.id}</Box>}
        <Box component='span' data-testid='server-osd-led' data-lit={off ? 'false' : 'true'} sx={{ position: 'absolute', left: '50%', bottom: 4, width: 4, height: 4, ml: '-2px', borderRadius: '50%', bgcolor: ledColor(cell.down, off, tone) }} />
      </Box>
    </Tooltip>
  )
}

/** The front of a server: `head` on its top strip, `drives` in the recess, `foot` under it. */
export default function Chassis({ off, minHeight, head, drives, foot }: Readonly<{ off: boolean; minHeight: number; head: ReactNode; drives: ReactNode; foot: ReactNode }>) {
  return (
    <Box
      className='server-card'
      data-off={off ? 'true' : 'false'}
      sx={{ display: 'grid', gridTemplateColumns: `${EAR}px minmax(0, 1fr) ${EAR_RIGHT}px`, bgcolor: 'var(--srv-metal)', border: '1px solid', borderColor: off ? 'error.main' : 'var(--srv-edge)', borderRadius: '4px', overflow: 'hidden' }}
      style={{ minHeight }}
    >
      <Box aria-hidden sx={{ position: 'relative', borderRight: '1px solid var(--srv-edge)' }}><Screw at='top' /><Screw at='bottom' /></Box>
      <Box sx={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 0.5, minWidth: 0, px: 1, py: 0.625 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, height: 20 }}>{head}</Box>
        <Box sx={{ display: 'flex', gap: '4px', p: '4px', minHeight: 40, minWidth: 0, bgcolor: 'var(--srv-recess)', borderRadius: '3px' }}>
          {drives && <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: '3px', minWidth: 0 }}>{drives}</Box>}
          <Box aria-hidden sx={{ flex: '1 1 0', minWidth: 0, borderRadius: '2px', backgroundImage: 'radial-gradient(var(--srv-edge) 1.2px, transparent 1.6px)', backgroundSize: '6px 6px' }} />
        </Box>
        <Box sx={{ lineHeight: '16px' }}>{foot}</Box>
      </Box>
      <Box aria-hidden sx={{ position: 'relative', borderLeft: '1px solid var(--srv-edge)' }}>
        <Screw at='top' />
        <Box component='span' sx={{ position: 'absolute', left: '50%', top: '50%', width: 8, height: 8, m: '-4px', borderRadius: '50%', bgcolor: off ? 'error.main' : 'success.main', border: '1px solid var(--srv-edge)' }} />
        <Screw at='bottom' />
      </Box>
    </Box>
  )
}
