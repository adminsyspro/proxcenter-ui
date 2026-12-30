'use client'
import { useTranslations } from 'next-intl'

/** The pager's own words in the user's language ("Rows per page", "1-25 of 40"); MUI only knows English. */
export function usePaginationLabels() {
  const t = useTranslations('common')
  return {
    labelRowsPerPage: t('rowsPerPage'),
    labelDisplayedRows: ({ from, to, count }: { from: number; to: number; count: number }) => t('displayedRows', { from, to, count }),
  }
}
