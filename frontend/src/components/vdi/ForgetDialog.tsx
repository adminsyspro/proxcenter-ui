'use client'

import { useTranslations } from 'next-intl'
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

interface Props {
  /** The computers that cannot leave their domain; none: closed. */
  computers: Array<{ id: string; name: string }>
  onClose: () => void
  onForget: () => void
}

/** The last thing said of these computers: from then on, ProxCenter no longer knows them. */
export default function ForgetDialog({ computers, onClose, onForget }: Props) {
  const t = useTranslations('vdi')
  const count = computers.length

  return (
    <Dialog open={count > 0} onClose={onClose} maxWidth='xs' fullWidth>
      <DialogTitle>{count > 0 ? t('forget.title', { count, name: computers[0].name }) : ''}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Typography variant='body2'>{count > 0 ? t('forget.confirm', { count }) : ''}</Typography>
        {count > 1 && (
          <Box component='ul' tabIndex={0} aria-label={t('forget.names')} sx={{ m: 0, mt: 1.5, pl: 2.5, maxHeight: 200, overflowY: 'auto' }}>
            {computers.map(c => <Typography key={c.id} component='li' variant='body2'>{c.name}</Typography>)}
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button color='error' variant='contained' onClick={() => { onForget(); onClose() }}>{t('forget.action', { count })}</Button>
      </DialogActions>
    </Dialog>
  )
}
