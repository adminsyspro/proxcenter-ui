'use client'
import { useEffect, useState } from 'react'
import { IconButton, Tooltip } from '@mui/material'
import { useTranslations } from 'next-intl'

/** Copies through the Clipboard API, or a hidden text area where it is missing (a page served over plain HTTP). */
async function writeClipboard(value: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return Promise.resolve(navigator.clipboard.writeText(value)).then(() => true, () => false)
  }
  const area = document.createElement('textarea')
  area.value = value
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  const ok = document.execCommand?.('copy') ?? false
  area.remove()
  return ok
}

/** A small button that copies `value` and says so; `label` names what it copies when the value is too long to show. */
export function CopyButton({ value, label: what }: { value: string; label?: string }) {
  const t = useTranslations('kubernetes.explorer.drawer')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  const label = copied ? t('copied') : what ?? t('copy', { value })
  return (
    <Tooltip title={label}>
      <IconButton
        size="small"
        aria-label={label}
        onClick={() => { void writeClipboard(value).then(setCopied) }}
        sx={{ p: 0.25 }}
      >
        <i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} style={{ fontSize: 13, opacity: copied ? 1 : 0.55 }} />
      </IconButton>
    </Tooltip>
  )
}
