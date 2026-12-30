'use client'

import { createContext, useContext, type ReactNode } from 'react'

import { createPortal } from 'react-dom'
import { Box } from '@mui/material'

/**
 * Where the page puts the buttons of its open tab: on the row of the tabs. Null
 * until that place is there, undefined where a tab is shown without its page.
 */
export const TabActionsSlot = createContext<HTMLElement | null | undefined>(undefined)

/** The buttons of a tab. They live in the tab, and leave with it. */
export default function TabActions({ children }: { children: ReactNode }) {
  const slot = useContext(TabActionsSlot)
  if (slot === null) return null
  const row = <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1.25 }}>{children}</Box>

  return slot ? createPortal(row, slot) : row
}
