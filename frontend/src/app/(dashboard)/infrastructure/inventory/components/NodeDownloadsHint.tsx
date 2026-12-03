'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Box, Collapse, IconButton, Link, Tooltip, Typography } from '@mui/material'

import type { NodeDownload } from '@/lib/migration/node-downloads'

/** The block an operator copies from: each file, where it goes, its checksum. */
export function nodeDownloadsText(downloads: readonly NodeDownload[]): string {
  return downloads
    .map(d => [d.url, `  -> ${d.dest}${d.dest.endsWith('/') ? d.file : ''}`, ...(d.sha256 ? [`  sha256 ${d.sha256}`] : [])].join('\n'))
    .join('\n')
}

/**
 * Under a failed node preparation (ui#1486): how a node without direct
 * Internet access still gets what the preparation downloads, either through
 * the proxy declared in Proxmox or from copies placed on the node beforehand.
 * Folded by default, under the error it explains.
 */
export default function NodeDownloadsHint({ downloads, testId }: Readonly<{ downloads: readonly NodeDownload[]; testId?: string }>) {
  const t = useTranslations('inventoryPage.esxiMigration')
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  if (downloads.length === 0) return null
  const text = nodeDownloadsText(downloads)

  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }).catch(() => {})
  }

  return (
    <Box sx={{ mt: 0.5 }} data-testid={testId}>
      <Link component="button" type="button" variant="caption" onClick={() => setOpen(o => !o)} underline="hover"
        sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25, color: 'inherit', fontWeight: 600 }}>
        <i className={open ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} style={{ fontSize: 14 }} />
        {t('nodeDownloadsToggle')}
      </Link>
      <Collapse in={open} unmountOnExit>
        <Typography variant="caption" sx={{ display: 'block', mt: 0.5, mb: 0.5 }}>
          {t('nodeDownloadsBody')}
        </Typography>
        <Box sx={{ position: 'relative' }}>
          <Box
            component="pre"
            sx={{ m: 0, p: 1, pr: 4, bgcolor: 'background.default', borderRadius: 1, fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}
          >{text}</Box>
          <Tooltip title={copied ? t('nodeDownloadsCopied') : t('nodeDownloadsCopy')}>
            <IconButton size="small" onClick={copy} aria-label={t('nodeDownloadsCopy')} sx={{ position: 'absolute', top: 2, right: 2 }}>
              <i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} style={{ fontSize: 14 }} />
            </IconButton>
          </Tooltip>
        </Box>
      </Collapse>
    </Box>
  )
}
