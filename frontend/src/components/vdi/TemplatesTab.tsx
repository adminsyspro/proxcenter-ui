'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, CardContent } from '@mui/material'

import { useSWRFetch } from '@/hooks/useSWRFetch'

import { vdiSend } from './api'
import { listOf } from './ListState'
import { RefusalText } from './PortalFields'
import TemplateBuildDialog, { type TemplateBuildBody } from './TemplateBuildDialog'
import TemplateBuildsList, { hasFailed } from './TemplateBuildsList'
import type { VdiOptions, VdiTemplateBuildRow } from './types'

/** The templates being prepared for the VDI. Nothing is asked for somebody who does not administer it. */
export function useTemplateBuilds(enabled: boolean) {
  const builds = useSWRFetch<{ data: VdiTemplateBuildRow[] }>(enabled ? '/api/v1/vdi/template-builds' : null, { refreshInterval: 30_000 })
  return { ...builds, failed: !!builds.data?.data.some(hasFailed) }
}

/**
 * The VDI tab of the templates (roadmap#285): those prepared for the pools of
 * desktops and of applications. The page shows it to who administers the VDI of
 * the whole tenant; the routes refuse anybody else.
 */
export default function TemplatesTab() {
  const t = useTranslations('vdi')
  const builds = useTemplateBuilds(true)
  const options = useSWRFetch<{ data: VdiOptions }>('/api/v1/vdi/options')
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const prepare = async (body: TemplateBuildBody) => {
    const r = await vdiSend('/api/v1/vdi/template-builds', 'POST', body)
    await builds.mutate()
    return r.ok === false ? { code: r.code, violations: r.violations } : null
  }

  const remove = async (b: VdiTemplateBuildRow) => {
    const r = await vdiSend(`/api/v1/vdi/template-builds/${b.id}`, 'DELETE')
    setError(r.ok === false ? r.code : null)
    await builds.mutate()
  }

  return (
    <CardContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }} data-testid='vdi-templates'>
      <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button size='small' variant='contained' startIcon={<i className='ri-instance-line' />} onClick={() => setPreparing(true)}>
          {t('templates.prepare')}
        </Button>
      </Box>
      {error && <Alert severity='error' onClose={() => setError(null)}><RefusalText code={error} /></Alert>}
      <TemplateBuildsList builds={listOf(builds)} onDelete={remove} />
      <TemplateBuildDialog open={preparing} options={options.data?.data ?? null} onClose={() => setPreparing(false)} onSubmit={prepare} />
    </CardContent>
  )
}
