'use client'

import { createContext, useId, useMemo, type ReactNode } from 'react'

import { Dialog } from '@mui/material'

/** What the head of a sheet needs of the dialog it is in; null beside a list. */
export const SheetContext = createContext<{ titleId: string; close: () => void } | null>(null)

/** The sheet of one entry over the page, in its middle. Its head names it, and has the button that closes it. */
export default function SheetDialog({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const titleId = useId()
  const sheet = useMemo(() => ({ titleId, close: onClose }), [titleId, onClose])

  return (
    <Dialog
      open={open} onClose={onClose} maxWidth={false} aria-labelledby={titleId}
      slotProps={{ paper: { sx: { width: 'min(1080px, 100% - 32px)', mx: 0, p: { xs: 4, md: 6 } } } }}
    >
      <SheetContext.Provider value={sheet}>{children}</SheetContext.Provider>
    </Dialog>
  )
}
