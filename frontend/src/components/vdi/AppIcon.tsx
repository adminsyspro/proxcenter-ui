'use client'

import { useState } from 'react'

import { Box } from '@mui/material'

/** As ProxCenter encodes them (lib/vdi/appIcon.ts): nothing else is ever loaded. */
const PNG_URI = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/

/** The icon of an application, beside its name; that of all applications when it has none. */
export default function AppIcon({ icon }: { icon: string | null }) {
  const [broken, setBroken] = useState<string | null>(null)

  if (icon && icon !== broken && PNG_URI.test(icon)) {
    return <Box component='img' src={icon} alt='' onError={() => setBroken(icon)} data-testid='vdi-app-icon' sx={{ width: 20, height: 20, flexShrink: 0 }} />
  }
  return <Box component='i' aria-hidden className='ri-apps-2-line' data-testid='vdi-app-icon' sx={{ fontSize: 20, lineHeight: 1, flexShrink: 0, opacity: 0.8 }} />
}
