'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

import Catalogue from '@/components/templates/catalogue/Catalogue'
import TabActions from '@/components/templates/catalogue/TabActions'
import { useCatalogueView } from '@/components/templates/catalogue/useCatalogueView'
import ViewSwitch from '@/components/templates/catalogue/ViewSwitch'
import GuestOsLogo from '@/components/ui/GuestOsLogo'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import { vdiSend } from './api'
import { hasFailed } from './BuildFailure'
import ListState, { listOf } from './ListState'
import PoolDialog, { type PoolBody } from './PoolDialog'
import { RefusalText } from './PortalFields'
import PoolWarnings, { sendPool } from './savePool'
import TemplateBuildDialog, { type TemplateBuildBody } from './TemplateBuildDialog'
import TemplateDetail from './TemplateDetail'
import TemplateEditDialog, { type TemplatePatch } from './TemplateEditDialog'
import { TemplateState, useSystemText, useTemplateActions, type TemplateAction } from './templateParts'
import TemplatesTable from './TemplatesTable'
import type { VdiOptions, VdiTemplateRow } from './types'

const BUILDS = '/api/v1/vdi/template-builds'

/** Errors after which ProxCenter may leave the copy alone: the confirmation must not promise it is destroyed. */
const COPY_MAY_STAY: Record<string, 'templates.deleteUnreachable' | 'templates.deleteUnrecognised'> = {
  build_connection_gone: 'templates.deleteUnreachable',
  build_copy_missing: 'templates.deleteUnrecognised',
  build_interrupted: 'templates.deleteUnrecognised',
}

/** The templates of the VDI. Nothing is asked for somebody who does not administer it. */
export function useTemplates(enabled: boolean) {
  const templates = useSWRFetch<{ data: VdiTemplateRow[] }>(enabled ? '/api/v1/vdi/templates' : null, { refreshInterval: 30_000 })
  return { ...templates, failed: !!templates.data?.data.some(x => x.build && hasFailed(x.build)) }
}

/**
 * The VDI tab of the templates (roadmap#285): those the pools of desktops and of
 * applications are made from. The page shows it to who administers the VDI of
 * the whole tenant; the routes refuse anybody else.
 */
export default function TemplatesTab() {
  const t = useTranslations('vdi')
  const systemText = useSystemText()
  const { view } = useCatalogueView('vdi')
  const templates = useTemplates(true)
  const options = useSWRFetch<{ data: VdiOptions }>('/api/v1/vdi/options')
  const [error, setError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [preparing, setPreparing] = useState(false)
  /** The template stays while its dialog fades out. */
  const [dialog, setDialog] = useState<{ open: TemplateAction['id'] | null; template: VdiTemplateRow | null }>({ open: null, template: null })
  const closeDialog = () => setDialog(d => ({ ...d, open: null }))
  const { template } = dialog

  const actionsOf = useTemplateActions((open, about) => {
    // A template may have been prepared since the choices of the form were read.
    if (open === 'pool') void options.mutate()
    setDialog({ open, template: about })
  })

  const prepare = async (body: TemplateBuildBody) => {
    const r = await vdiSend(BUILDS, 'POST', body)
    await templates.mutate()
    return r.ok === false ? { code: r.code, violations: r.violations } : null
  }

  const edit = async ({ build }: VdiTemplateRow, patch: TemplatePatch) => {
    const r = await vdiSend(`${BUILDS}/${build!.id}`, 'PATCH', patch)
    await templates.mutate()
    return r.ok === false ? { code: r.code, violations: r.violations } : null
  }

  const remove = async ({ build }: VdiTemplateRow) => {
    const r = await vdiSend(`${BUILDS}/${build!.id}`, 'DELETE')
    setError(r.ok === false ? r.code : null)
    await templates.mutate()
  }

  const createPool = async (body: PoolBody) => {
    const r = await sendPool(null, body)
    if (r.ok === false) {
      // A loan ended since the choices were read.
      if (r.code === 'domain_not_found') await options.mutate()
      return r.code
    }
    setWarnings(r.warnings)
    await templates.mutate()
    return null
  }

  const list = listOf(templates)
  const build = template?.build
  const done = build?.step === 'done'

  return (
    <Box data-testid='vdi-templates' sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <TabActions>
        <ViewSwitch catalogue='vdi' />
        <Button size='small' variant='contained' startIcon={<i className='ri-instance-line' />} onClick={() => setPreparing(true)}>{t('templates.prepare')}</Button>
      </TabActions>

      {(error || warnings.length > 0) && (
        <Box sx={{ p: 4, display: 'flex', flexDirection: 'column', gap: 2 }}>
          {error && <Alert severity='error' onClose={() => setError(null)}><RefusalText code={error} /></Alert>}
          <PoolWarnings warnings={warnings} onChange={setWarnings} />
        </Box>
      )}

      {typeof list === 'string' ? <Box sx={{ p: 4 }}><ListState state={list} onRetry={() => void templates.mutate()} /></Box> : list.length === 0 ? (
        <Typography variant='body2' sx={{ py: 12, textAlign: 'center', color: 'text.secondary' }}>{t('templates.empty')}</Typography>
      ) : (
        <Catalogue
          view={view === 'table' ? 'table' : 'list'}
          label={t('templates.name')}
          items={list}
          keyOf={x => x.key}
          entryOf={x => ({ logo: <GuestOsLogo guestOs={x.system} size={22} />, title: x.name, subtitle: systemText(x.system), mark: <TemplateState template={x} iconOnly /> })}
          sheet={x => <TemplateDetail template={x} actions={actionsOf(x)} />}
          table={open => <TemplatesTable templates={list} actionsOf={actionsOf} onOpen={open} />}
        />
      )}

      <TemplateBuildDialog open={preparing} options={options.data?.data ?? null} onClose={() => setPreparing(false)} onSubmit={prepare} />
      <TemplateEditDialog open={dialog.open === 'edit'} template={template} onClose={closeDialog} onSubmit={edit} />
      <PoolDialog
        open={dialog.open === 'pool'} options={options.data?.data ?? null} reading={options.isValidating} onClose={closeDialog} onSubmit={createPool}
        template={template && template.vmid !== null ? { connectionId: template.connectionId, vdcId: template.vdcId, vmid: template.vmid, server: template.system === 'windows_server' } : null}
      />
      <Dialog open={dialog.open === 'delete'} onClose={closeDialog} maxWidth='xs' fullWidth>
        <DialogTitle>{template ? t(done ? 'templates.forgetTitle' : 'templates.deleteTitle', { name: template.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{t(done ? 'templates.deleteDone' : COPY_MAY_STAY[build?.error ?? ''] ?? 'templates.deleteCopy')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={closeDialog}>{t('common.cancel')}</Button>
          <Button color={done ? 'primary' : 'error'} variant='contained' onClick={() => { if (template) void remove(template); closeDialog() }}>
            {t(done ? 'templates.forget' : 'templates.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
