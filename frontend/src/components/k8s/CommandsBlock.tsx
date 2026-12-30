'use client'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

/** The commands an admin runs on a Proxmox node, with a copy button. */
export function CommandsBlock({ commands }: { commands: string[] }) {
  const t = useTranslations('kubernetes.infra.dialog')
  return (
    <Box sx={{ position: 'relative', border: '1px solid', borderColor: 'divider', borderRadius: 1, bgcolor: 'action.hover', p: 1, pr: 5 }}>
      {commands.map(c => (
        <Typography key={c} component="div" sx={{ fontFamily: 'monospace', fontSize: '0.75rem', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{c}</Typography>
      ))}
      <Tooltip title={t('copy')}>
        <IconButton size="small" aria-label={t('copy')} onClick={() => void navigator.clipboard?.writeText(commands.join('\n'))} sx={{ position: 'absolute', top: 4, right: 4 }}>
          <i className="ri-file-copy-line" style={{ fontSize: 16 }} />
        </IconButton>
      </Tooltip>
    </Box>
  )
}

