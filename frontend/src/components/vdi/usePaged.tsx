'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { TablePagination } from '@mui/material'

import { PAGE_SIZES, STICKY_PAGER_SX } from '@/components/ui/PagedRows'
import { pageOf } from '@/lib/paging'

/**
 * Client-side paging of a table (same sizes and pager as PagedRows, whose
 * pager is a div and cannot sit inside a tbody): the rows of the current page,
 * and the pager to render under the table once the list exceeds a page.
 */
export function usePaged<T>(items: T[], testId?: string) {
  const t = useTranslations()
  const [page, setPage] = useState(0)
  const [perPage, setPerPage] = useState(PAGE_SIZES[0])
  const { rows, page: current } = pageOf(items, page, perPage)
  const pager = items.length > PAGE_SIZES[0]
    ? (
      <TablePagination
        component='div'
        count={items.length}
        page={current}
        onPageChange={(_e, p) => setPage(p)}
        rowsPerPage={perPage}
        onRowsPerPageChange={e => { setPerPage(Number(e.target.value)); setPage(0) }}
        rowsPerPageOptions={PAGE_SIZES}
        labelRowsPerPage={t('common.rowsPerPage')}
        sx={STICKY_PAGER_SX}
        data-testid={testId}
      />
    )
    : null
  return { rows, pager }
}
