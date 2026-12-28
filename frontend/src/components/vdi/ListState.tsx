'use client'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, CircularProgress } from '@mui/material'

import type { VdiList } from './types'

/** What a request has given so far: its rows, kept when a later refresh fails, or why there are none to show. */
export function listOf<T>(answer: { data?: { data: T[] }; error?: unknown }): VdiList<T> {
  return answer.data?.data ?? (answer.error ? 'error' : 'loading')
}

/** In the place of a table whose rows are not there: still loading, or the request failed. */
export default function ListState({ state, onRetry }: { state: 'loading' | 'error'; onRetry?: () => void }) {
  const t = useTranslations('vdi')
  const tc = useTranslations('common')

  if (state === 'error') {
    return <Alert severity='error' action={onRetry && <Button size='small' color='inherit' onClick={onRetry}>{tc('retry')}</Button>}>{t('common.loadError')}</Alert>
  }

  return <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={24} /></Box>
}
