'use client'
import { Box, Typography } from '@mui/material'

const LABEL_WIDTH = 150

/** One fact per line, icon and label aligned with the lines around it. */
export function Line({ icon, label, children, labelWidth = LABEL_WIDTH }: { icon: string; label: string; children: React.ReactNode; labelWidth?: number }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minHeight: 32 }}>
      <i className={icon} style={{ fontSize: 16, opacity: 0.75, width: 18 }} />
      <Typography variant="body2" sx={{ color: 'text.secondary', width: labelWidth, flexShrink: 0 }}>{label}</Typography>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}
