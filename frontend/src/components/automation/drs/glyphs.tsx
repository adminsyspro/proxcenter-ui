'use client'

import Box from '@mui/material/Box'

// Same palette as the dashboard's Guests per Node widget, so a node reads the
// same everywhere in the DRS page. The guest glyph lives in common/GuestGlyph.
const NODE_STATUS_COLORS: Record<string, string> = { online: '#4caf50', unknown: '#9e9e9e', maintenance: '#ff9800' }

export const nodeStatusColor = (status?: string) => (status ? NODE_STATUS_COLORS[status] || '#f44336' : '#9e9e9e')

/** Node glyph: the Proxmox logo with the status dot, as on every node row of the product. */
export const NodeGlyph = ({ status, dark, dotBorder }: { status?: string; dark: boolean; dotBorder: string }) => (
  <Box component='span' sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
    <img src={dark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt='' width={14} height={14} style={{ opacity: 0.8 }} />
    <Box component='span' sx={{ position: 'absolute', bottom: -1, right: -2, width: 6, height: 6, borderRadius: '50%', bgcolor: nodeStatusColor(status), border: `1px solid ${dotBorder}` }} />
  </Box>
)
