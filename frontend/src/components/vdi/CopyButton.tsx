'use client'

import { useEffect, useState } from 'react'

import { useTranslations } from 'next-intl'
import { IconButton, Tooltip } from '@mui/material'

interface Props {
  text: string
  /** Accessible name and tooltip of the button. */
  label: string
}

/** Copies a value (an id, a fingerprint, a configuration block) and says so for a moment. */
export default function CopyButton({ text, label }: Props) {
  const t = useTranslations('vdi')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const id = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(id)
  }, [copied])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch { /* clipboard refused: the value stays selectable */ }
  }

  return (
    <Tooltip title={copied ? t('portals.copied') : label}>
      <IconButton size='small' aria-label={label} onClick={copy}><i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} /></IconButton>
    </Tooltip>
  )
}
