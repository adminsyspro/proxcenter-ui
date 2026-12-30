'use client'
import { Box, Typography, useTheme } from '@mui/material'

/** A Proxmox host as /connections/:id/nodes gives it: CPU as a 0-1 share, memory in bytes. */
export interface HostLoad {
  node: string
  cpu?: number
  mem?: number
  maxmem?: number
}

/** "CPU: 24% · RAM: 57%", or the part Proxmox gave. */
function loadText(h: HostLoad): string {
  const parts: string[] = []
  if (typeof h.cpu === 'number') parts.push(`CPU: ${Math.round(h.cpu * 100)}%`)
  if (typeof h.mem === 'number' && typeof h.maxmem === 'number' && h.maxmem > 0) parts.push(`RAM: ${Math.round((h.mem / h.maxmem) * 100)}%`)
  return parts.join(' · ')
}

/** A host in a select: the Proxmox logo, its name and the CPU and memory in use. */
export function HostOptionContent({ host }: Readonly<{ host: HostLoad }>) {
  const theme = useTheme()
  const load = loadText(host)
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%', minWidth: 0 }}>
      <img
        src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'}
        alt=""
        width={16}
        height={16}
        style={{ opacity: 0.8, flexShrink: 0 }}
      />
      <Typography variant="body2" noWrap>{host.node}</Typography>
      {load && <Typography variant="caption" sx={{ opacity: 0.5, ml: 'auto', flexShrink: 0 }}>{load}</Typography>}
    </Box>
  )
}
