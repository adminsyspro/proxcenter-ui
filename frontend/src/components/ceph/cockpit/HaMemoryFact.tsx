'use client'

import { useState } from 'react'

import { Box, ButtonBase, Popover, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material'
import { useFormatter, useTranslations } from 'next-intl'

import { binaryUnit } from '@/lib/ceph/overview'
import { missingMemory, type HaMemory, type SiteLoss } from '@/lib/ceph/siteHaMemory'

import { StateDot, TABULAR } from './ui'

/*
   "HA memory", the last figure of the site strip: whether the HA guests of a lost site fit in the memory of the
   others. A click opens the count, site by site.
*/

const DOT = { ok: 'ok', fail: 'warn', none: 'muted', unknown: 'muted' } as const

/** "1.5 GiB", "105 GiB", in the format of the language. */
function useMemorySize(): (bytes: number) => string {
  const format = useFormatter()

  return bytes => {
    const { divisor, unit } = binaryUnit(bytes)
    const value = bytes / divisor

    return `${format.number(value, { maximumFractionDigits: value < 10 ? 1 : 0 })} ${unit}`
  }
}

function useLossText(): (loss: SiteLoss) => string {
  const t = useTranslations('cephCockpit.overview.sites.ha')
  const memorySize = useMemorySize()

  return loss => {
    const missing = missingMemory(loss)

    if (loss.unplaced.length === 0) return t('fits')

    if (missing > 0) return t('missing', { size: memorySize(missing) })
    if (loss.blocked.length > 0) return t('blocked', { guest: loss.blocked[0], count: loss.blocked.length - 1 })

    return t('noFit', { guest: loss.unplaced[0].label, count: loss.unplaced.length - 1 })
  }
}

const HEAD = ['site', 'guests', 'need', 'free', 'result'] as const
const cell = { fontSize: 13, height: 36, py: 0, px: 1, '&:first-of-type': { pl: 0 }, '&:last-of-type': { pr: 0 }, ...TABULAR } as const

export default function HaMemoryFact({ ha }: Readonly<{ ha: HaMemory }>) {
  const t = useTranslations('cephCockpit.overview')
  const ui = useTranslations('cephCockpit.ui')
  const lossText = useLossText()
  const memorySize = useMemorySize()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const short = { ok: () => t('sites.ha.enough'), none: () => t('sites.ha.noGuest'), unknown: () => t('missing'), fail: () => (ha.worst ? lossText(ha.worst) : '') }[ha.state]()

  return (
    <Box data-testid='site-fact-ha' data-state={ha.state} sx={{ px: 2, borderLeft: '1px solid', borderColor: 'divider', whiteSpace: 'nowrap', '&:last-of-type': { pr: 0 } }}>
      <ButtonBase
        aria-haspopup='dialog'
        aria-expanded={anchor !== null}
        onClick={e => setAnchor(e.currentTarget)}
        sx={{ display: 'block', textAlign: 'left', font: 'inherit', lineHeight: 'inherit', borderRadius: 0.5, '&:hover .ri-information-line': { color: 'primary.main' }, '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 3 } }}
      >
        <Typography component='span' variant='caption' sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'text.secondary' }}>
          {t('sites.fact.ha')}
          <i className='ri-information-line' style={{ fontSize: 13 }} aria-hidden />
        </Typography>
        <Box component='span' sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 13, fontWeight: 600, ...TABULAR }}>
          <StateDot state={DOT[ha.state]} size={8} />
          {short}
        </Box>
      </ButtonBase>
      <Popover
        open={anchor !== null}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{ paper: { role: 'dialog', 'aria-label': t('sites.ha.question'), sx: { mt: 2, p: 2, border: '1px solid', borderColor: 'divider', width: 640, maxWidth: 'calc(100vw - 32px)' } } }}
      >
        <Typography sx={{ fontSize: 14, fontWeight: 700, mb: 1 }}>{t('sites.ha.question')}</Typography>
        {ha.state === 'unknown' ? (
          <Typography variant='body2' sx={{ color: 'text.secondary', fontSize: 12.5 }}>{t('sites.ha.unread')}</Typography>
        ) : (
          <>
            <Table size='small'>
              <TableHead>
                <TableRow>
                  {HEAD.map((k, i) => <TableCell key={k} align={i === 0 ? 'left' : 'right'} sx={{ ...cell, fontSize: 12, color: 'text.secondary' }}>{t(`sites.ha.col.${k}`)}</TableCell>)}
                </TableRow>
              </TableHead>
              <TableBody>
                {ha.losses.map(l => (
                  <TableRow key={l.site} data-testid={`ha-loss-${l.site}`}>
                    <TableCell sx={{ ...cell, fontWeight: 600 }}>{l.site}</TableCell>
                    <TableCell align='right' sx={cell}>{l.guests}</TableCell>
                    <TableCell align='right' sx={cell}>{memorySize(l.need)}</TableCell>
                    <TableCell align='right' sx={cell}>{memorySize(l.free)}</TableCell>
                    <TableCell align='right' sx={{ ...cell, fontWeight: 600 }}>
                      <Box component='span' sx={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 0.75 }}>
                        <Box component='i' className={l.unplaced.length > 0 ? 'ri-alert-fill' : 'ri-checkbox-circle-fill'} aria-hidden sx={{ fontSize: 15, color: l.unplaced.length > 0 ? 'warning.main' : 'success.main' }} />
                        {lossText(l)}
                      </Box>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <Typography component='p' variant='body2' sx={{ color: 'text.secondary', fontSize: 12, mt: 1.25 }}>
              {[
                t('sites.ha.basis'),
                ha.unmanaged > 0 && t('sites.ha.unmanaged', { count: ha.unmanaged }),
                ha.outside.length > 0 && t('sites.ha.outside', { nodes: ha.outside.join(ui('listSeparator')), count: ha.outside.length }),
              ].filter(Boolean).join(' ')}
            </Typography>
          </>
        )}
      </Popover>
    </Box>
  )
}
