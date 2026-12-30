'use client'
import { Box, LinearProgress, Typography } from '@mui/material'

import { formatBytes } from '@/utils/format'

/** What a storage option shows: its name, and its use when Proxmox gave it. */
export interface StorageUsage {
  storage: string
  total?: number
  used?: number
  avail?: number
}

/** A storage in a select: its name, a bar of its use and its free space. */
export function StorageOptionContent({ s }: Readonly<{ s: StorageUsage }>) {
  const hasUsage = typeof s.total === 'number' && s.total > 0
  const usedPct = hasUsage ? Math.round(((s.used ?? 0) / (s.total as number)) * 100) : 0
  let barColor = 'success.main'
  if (usedPct > 90) barColor = 'error.main'
  else if (usedPct > 70) barColor = 'warning.main'

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, width: '100%' }}>
      <Typography variant="body2" sx={{ flexShrink: 0 }}>
        {s.storage}
      </Typography>
      {hasUsage && (
        <>
          <LinearProgress
            variant="determinate"
            value={usedPct}
            sx={{
              flex: 1,
              minWidth: 60,
              height: 6,
              borderRadius: 1,
              bgcolor: 'action.hover',
              '& .MuiLinearProgress-bar': { borderRadius: 1, bgcolor: barColor },
            }}
          />
          <Typography variant="caption" sx={{ opacity: 0.5, flexShrink: 0 }}>
            {formatBytes(s.avail ?? 0)} free
          </Typography>
        </>
      )}
    </Box>
  )
}
