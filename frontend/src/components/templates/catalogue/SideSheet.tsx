'use client'

import { createContext, useId, useMemo, type ReactNode } from 'react'

import { Drawer } from '@mui/material'

/** What the head of a sheet needs of the panel it is in; null beside a list. */
export const SheetContext = createContext<{ titleId: string; close: () => void } | null>(null)

/** The sheet of one entry over the page, on the right. Its head names it, and has the button that closes it. */
export default function SideSheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const titleId = useId()
  const sheet = useMemo(() => ({ titleId, close: onClose }), [titleId, onClose])

  return (
    <Drawer
      anchor='right' open={open} onClose={onClose}
      slotProps={{ paper: { role: 'dialog', 'aria-modal': true, 'aria-labelledby': titleId, sx: { width: 'min(780px, 96vw)', p: 2.5 } } }}
    >
      <SheetContext.Provider value={sheet}>{children}</SheetContext.Provider>
    </Drawer>
  )
}
