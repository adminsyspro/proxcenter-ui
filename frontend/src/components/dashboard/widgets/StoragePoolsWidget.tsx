'use client'

import React, { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Chip, CircularProgress, LinearProgress, Typography, useTheme } from '@mui/material'

import { formatBytes } from '@/utils/format'
import { widgetColors } from './themeColors'

/** A PVE storage of /connections/{id}/storage, with the connection it came from. */
interface StorageRow {
  storage: string
  type?: string
  used: number
  total: number
  connectionName: string
  connectionId: string
}

type ConnectionStorage = Omit<StorageRow, 'connectionName' | 'connectionId'>

function StoragePoolsWidget() {
  const t = useTranslations()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const c = widgetColors(isDark)
  const [storages, setStorages] = useState<StorageRow[]>([])
  const [loadingStorages, setLoadingStorages] = useState(true)

  useEffect(() => {
    const fetchStorages = async () => {
      try {
        // Recuperer les storages de toutes les connexions
        const connRes = await fetch('/api/v1/connections?type=pve')

        if (!connRes.ok) return
        const connJson = await connRes.json()
        const connections: Array<{ id: string; name: string }> = connJson?.data || []

        const allStorages: StorageRow[] = []

        await Promise.all(connections.map(async (conn) => {
          try {
            const res = await fetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/storage`)

            if (res.ok) {
              const json = await res.json()
              const storageList: ConnectionStorage[] = Array.isArray(json?.data) ? json.data : []

              storageList.forEach(s => {
                if (s.total && s.total > 0) {
                  allStorages.push({
                    ...s,
                    connectionName: conn.name,
                    connectionId: conn.id,
                  })
                }
              })
            }
          } catch (e) {
            console.error(`Failed to fetch storage for ${conn.id}:`, e)
          }
        }))

        // Trier par utilisation decroissante
        allStorages.sort((a, b) => {
          const aUsage = a.total ? (a.used / a.total) : 0
          const bUsage = b.total ? (b.used / b.total) : 0

          return bUsage - aUsage
        })

        setStorages(allStorages)
      } catch (e) {
        console.error('Failed to fetch storages:', e)
      } finally {
        setLoadingStorages(false)
      }
    }

    void fetchStorages()
  }, [])

  if (loadingStorages) {
    return (
      <Box
        sx={{
          height: '100%',
          bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
          border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
          borderRadius: 'var(--proxcenter-card-radius)', p: 1.5,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}
      >
        <CircularProgress size={24} />
      </Box>
    )
  }

  if (storages.length === 0) {
    return (
      <Box
        sx={{
          height: '100%',
          bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
          border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
          borderRadius: 'var(--proxcenter-card-radius)', p: 2,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          transition: 'border-color 0.2s, box-shadow 0.2s',
          '&:hover': { borderColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)', boxShadow: isDark ? '0 2px 8px rgba(0,0,0,0.3)' : '0 2px 8px rgba(0,0,0,0.08)' },
        }}
      >
        <Alert severity='info' sx={{ width: '100%' }}>{t('common.noData')}</Alert>
      </Box>
    )
  }

  return (
    <Box
      sx={{
        height: '100%',
        bgcolor: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)',
        border: '1px solid', borderColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
        borderRadius: 'var(--proxcenter-card-radius)', p: 1.5,
        overflow: 'auto',
        transition: 'border-color 0.2s, box-shadow 0.2s',
        '&:hover': { borderColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)', boxShadow: isDark ? '0 2px 8px rgba(0,0,0,0.3)' : '0 2px 8px rgba(0,0,0,0.08)' },
      }}
    >
      {storages.slice(0, 8).map((storage, idx) => {
        const usagePct = storage.total ? Math.round((storage.used / storage.total) * 100) : 0
        const color = usagePct > 90 ? '#f44336' : usagePct > 75 ? '#ff9800' : '#4caf50'

        return (
          <Box
            key={idx}
            sx={{
              py: 0.75,
              borderBottom: idx < storages.length - 1 ? '1px solid' : 'none',
              borderColor: c.borderLight
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 0.5 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                <i className='ri-hard-drive-2-line' style={{ fontSize: '1rem', opacity: 0.65 }} />
                <Typography variant='caption' sx={{ fontWeight: 700, fontSize: '0.7857rem' }}>
                  {storage.storage}
                </Typography>
                <Chip
                  size='small'
                  label={storage.type || 'dir'}
                  sx={{ height: 16, fontSize: '0.6429rem', opacity: 0.7 }}
                />
              </Box>
            </Box>
            <Box sx={{ position: 'relative' }}>
              <LinearProgress
                variant='determinate'
                value={usagePct}
                sx={{
                  height: 14, borderRadius: 0, bgcolor: c.surfaceActive,
                  '& .MuiLinearProgress-bar': { borderRadius: 0, background: 'linear-gradient(90deg, #22c55e 0%, #eab308 50%, #ef4444 100%)', backgroundSize: usagePct > 0 ? `${(100 / usagePct) * 100}% 100%` : '100% 100%' }
                }}
              />
              <Typography variant='caption' sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.6rem', fontWeight: 700, color: '#fff', lineHeight: 1, textShadow: '0 0 2px rgba(0,0,0,0.5)' }}>{usagePct}%</Typography>
            </Box>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 0.25 }}>
              <Typography variant='caption' sx={{ opacity: 0.65, fontSize: '0.6429rem' }}>
                {storage.connectionName}
              </Typography>
              <Typography variant='caption' sx={{ opacity: 0.65, fontSize: '0.6429rem' }}>
                {formatBytes(storage.used)} / {formatBytes(storage.total)}
              </Typography>
            </Box>
          </Box>
        )
      })}
    </Box>
  )
}

export default React.memo(StoragePoolsWidget)
