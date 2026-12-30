'use client'

import { Box, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { GuestGlyph, NodeGlyph } from '@/components/ui/glyphs'

const ROW_SX = { display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 } as const

/** A VM: its glyph with its power, its name and its number. */
export function GuestCell({ name, vmid, power }: { name?: string | null; vmid: number | string; power?: string }) {
  const theme = useTheme()

  return (
    <Box sx={ROW_SX}>
      <GuestGlyph status={power} dotBorder={theme.palette.background.paper} />
      {name && <Typography variant='body2' noWrap title={name}>{name}</Typography>}
      <Typography variant='body2' noWrap sx={{ color: 'text.secondary', flexShrink: 0 }}>{`#${vmid}`}</Typography>
    </Box>
  )
}

/** The node of a VM: online while Proxmox tells the power of that VM, else nothing is said of it. */
export function NodeCell({ node, power }: { node: string; power?: string }) {
  const theme = useTheme()

  return (
    <Box sx={ROW_SX}>
      <NodeGlyph status={!power || power === 'unknown' ? undefined : 'online'} dark={theme.palette.mode === 'dark'} dotBorder={theme.palette.background.paper} />
      <Typography variant='body2' noWrap title={node}>{node}</Typography>
    </Box>
  )
}
