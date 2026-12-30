'use client'

import { Box } from '@mui/material'

/** Kubernetes blue, the colour of its logo. */
const K8S_BLUE = '#326CE5'

const CENTRED = { position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', userSelect: 'none' } as const
const FADED = { opacity: 0.06, pointerEvents: 'none' } as const

/**
 * A large faded picture behind a page of the Kubernetes home: an image or an
 * icon of the font. Decoration only, hidden from the pointer and screen readers.
 * Its parent must be positioned.
 */
export default function PageBackdrop({ src, icon }: { src?: string; icon?: string }) {
  if (src) {
    return <Box component="img" src={src} alt="" data-backdrop style={FADED} sx={{ ...CENTRED, width: 'min(180px, 25%)' }} />
  }
  return (
    <Box component="i" className={icon} aria-hidden="true" data-backdrop style={FADED} sx={{ ...CENTRED, fontSize: 160, lineHeight: 1, color: K8S_BLUE }} />
  )
}
