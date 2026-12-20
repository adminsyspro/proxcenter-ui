'use client'

import { useTranslations } from 'next-intl'

import { Box, Button, Typography } from '@mui/material'

// Shown by proxy.ts while the data keys cannot be loaded (roadmap#311): the
// key-encrypting key is missing or its provider cannot be reached. The cause
// is in the server log, never on this page.
export default function KeyUnavailablePage() {
  const t = useTranslations('keyUnavailable')

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
        px: 3,
        textAlign: 'center',
      }}
    >
      <i className='ri-lock-2-line' style={{ fontSize: 40, opacity: 0.7 }} />
      <Typography variant='h5' component='h1'>
        {t('title')}
      </Typography>
      <Typography variant='body1' sx={{ opacity: 0.8, maxWidth: 560 }}>
        {t('body')}
      </Typography>
      <Box sx={{ display: 'flex', gap: 1 }}>
        <Button variant='outlined' size='small' onClick={() => window.location.assign('/home')}>
          {t('retry')}
        </Button>
        <Button size='small' onClick={() => window.location.assign('/settings?tab=tls')}>
          {t('recover')}
        </Button>
      </Box>
    </Box>
  )
}
