'use client'

import { useTranslations } from 'next-intl'
import { Alert, Box, CircularProgress } from '@mui/material'

import type { VdiList } from './types'

/** What a request has given so far: its rows, kept when a later refresh fails, or why there are none to show. */
export function listOf<T>(answer: { data?: { data: T[] }; error?: unknown }): VdiList<T> {
  return answer.data?.data ?? (answer.error ? 'error' : 'loading')
}

/** In the place of a table whose rows are not there: still loading, or the request failed. */
export default function ListState({ state }: { state: 'loading' | 'error' }) {
  const t = useTranslations('vdi')

  if (state === 'error') return <Alert severity='error'>{t('common.loadError')}</Alert>

  return <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={24} /></Box>
}
