'use client'

import type { ReactNode } from 'react'

import { Box } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import type { useTranslations } from 'next-intl'

import type { HostGroup } from '@/lib/ceph/hostMap'

import { softColor } from './ui'

type Translate = ReturnType<typeof useTranslations<'cephCockpit'>>

type Tone = 'neutral' | 'ok' | 'info' | 'warning' | 'error'

const HUE = { ok: 'success', info: 'info', warning: 'warning', error: 'error' } as const

export function Tag({ children, tone = 'neutral', title }: Readonly<{ children: ReactNode; tone?: Tone; title?: string }>) {
  const theme = useTheme()
  const color = tone === 'neutral' ? 'text.secondary' : `${HUE[tone]}.main`
  const bg = tone === 'neutral' ? 'action.hover' : softColor(theme, HUE[tone], 0.12)

  return (
    <Box
      component='span'
      title={title}
      sx={{
        display: 'inline-flex', alignItems: 'center', gap: 0.375, flex: 'none', fontSize: 10.5, fontWeight: 600, lineHeight: 1.7,
        px: 0.75, borderRadius: 1, color, bgcolor: bg, whiteSpace: 'nowrap',
      }}
    >
      {children}
    </Box>
  )
}

/** The services and the flags of a host. */
export function HostTags({ host, flags, t }: Readonly<{ host: HostGroup; flags: string[]; t: Translate }>) {
  const leader = host.mon?.leader ? t('overview.hostMap.monLeader') : undefined

  return (
    <>
      {host.mon && (
        <Tag
          tone={host.mon.inQuorum ? 'ok' : 'error'}
          title={host.mon.inQuorum ? leader : t('overview.hostMap.monOutOfQuorum')}
        >
          {t('overview.hostMap.mon')}
          {leader && <i className='ri-star-fill' style={{ fontSize: 9 }} aria-label={leader} />}
        </Tag>
      )}
      {host.mgr && <Tag>{host.mgr === 'active' ? t('overview.hostMap.mgrActive') : t('overview.hostMap.mgrStandby')}</Tag>}
      {host.mds > 0 && <Tag>{t('overview.hostMap.mds')}</Tag>}
      {flags.map(f => (
        <Tag key={f} tone='info'>
          <i className='ri-flag-line' style={{ fontSize: 10 }} aria-hidden />
          {f}
        </Tag>
      ))}
    </>
  )
}
