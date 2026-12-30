'use client'

import { useEffect, type ReactNode } from 'react'

import { Box } from '@mui/material'

import type { CockpitFocus } from './CephCockpit'
import { fillColumnLg } from './ui'

/** The blocks a link can lead to, each on its own tab. */
export const FOCUS_IDS: Record<CockpitFocus['kind'], string> = { flags: 'ceph-overview-hosts', recovery: 'ceph-perf-recovery' }

const HIGHLIGHT_MS = 1600

/** Scrolls to the block a link points at, once per click (nonce), when this tab holds it. */
export function useFocusedBlock(focus: CockpitFocus | null) {
  const nonce = focus?.nonce
  const kind = focus?.kind

  useEffect(() => {
    if (!kind || nonce === undefined) return

    const el = document.getElementById(FOCUS_IDS[kind])

    if (!el) return
    el.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    // The block lights up briefly: a DOM attribute, the highlight is not React state.
    el.dataset.focused = 'true'
    const timer = setTimeout(() => { el.dataset.focused = 'false' }, HIGHLIGHT_MS)

    return () => {
      clearTimeout(timer)
      el.dataset.focused = 'false'
    }
  }, [kind, nonce])
}

/** Wraps the block a link can scroll to, lights it up briefly when it does, and lets it grow into the free height. */
export default function Focusable({ kind, children }: Readonly<{ kind: CockpitFocus['kind']; children: ReactNode }>) {
  return (
    <Box
      id={FOCUS_IDS[kind]}
      sx={[
        {
          minWidth: 0,
          scrollMarginTop: 120, borderRadius: 1.5,
          outline: '2px solid', outlineOffset: 2, outlineColor: 'transparent', transition: 'outline-color 400ms',
          '&[data-focused="true"]': { outlineColor: 'info.main' },
        },
        fillColumnLg,
      ]}
    >
      {children}
    </Box>
  )
}
