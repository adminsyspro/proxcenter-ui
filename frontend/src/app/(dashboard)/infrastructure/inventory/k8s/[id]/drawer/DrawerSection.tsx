'use client'
import { useState, type ReactNode } from 'react'
import { Box, Collapse, Typography } from '@mui/material'

/** A titled, foldable section of a resource drawer. */
export function DrawerSection({
  title, icon, count, defaultOpen = true, children,
}: { title: string; icon?: string; count?: number; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <Box sx={{ borderTop: 1, borderColor: 'divider', pt: 1, mt: 1 }}>
      <Box
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen((o) => !o) } }}
        sx={{ display: 'flex', alignItems: 'center', gap: 0.75, cursor: 'pointer', userSelect: 'none', borderRadius: 0.5, '&:focus-visible': { outline: '1px solid', outlineColor: 'primary.main' } }}
      >
        <i className={open ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} style={{ fontSize: 16, opacity: 0.5 }} />
        {icon && <i className={icon} style={{ fontSize: 14, opacity: 0.6 }} />}
        <Typography variant="caption" sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8 }}>
          {title}
        </Typography>
        {typeof count === 'number' && (
          <Typography variant="caption" sx={{ opacity: 0.5 }}>({count})</Typography>
        )}
      </Box>
      <Collapse in={open}><Box sx={{ pt: 0.75, pl: 2.75 }}>{children}</Box></Collapse>
    </Box>
  )
}
