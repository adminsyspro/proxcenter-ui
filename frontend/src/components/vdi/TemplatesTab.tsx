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
import PoolUpdateDialog, { type PoolUpdateBody } from './PoolUpdateDialog'
import PoolWarnings, { sendPool } from './savePool'
import TemplateBuildDialog, { type TemplateBuildBody } from './TemplateBuildDialog'
import TemplateDetail from './TemplateDetail'
import TemplateEditDialog, { type TemplatePatch } from './TemplateEditDialog'
import { BehindBadge, isMoving, TemplateState, useSystemText, useTemplateActions, type TemplateAction } from './templateParts'
import TemplatesTable from './TemplatesTable'
import TemplateVersionDialog, { type TemplateVersionBody } from './TemplateVersionDialog'
import type { VdiOptions, VdiTemplateBuildRow, VdiTemplatePool, VdiTemplateRow, VdiTemplateVersion } from './types'

const BUILDS = '/api/v1/vdi/template-builds'
const TEMPLATES = '/api/v1/vdi/templates'
const updateUrl = ({ id }: VdiTemplatePool) => `/api/v1/vdi/pools/${id}/update`

/** Errors after which ProxCenter may leave the copy alone: the confirmation must not promise it is destroyed. */
const COPY_MAY_STAY: Record<string, 'templates.deleteUnreachable' | 'templates.deleteUnrecognised'> = {
  build_connection_gone: 'templates.deleteUnreachable',
  build_copy_missing: 'templates.deleteUnrecognised',
  build_interrupted: 'templates.deleteUnrecognised',
}

const copyText = (build: VdiTemplateBuildRow | null | undefined) => COPY_MAY_STAY[build?.error ?? ''] ?? 'templates.deleteCopy'

interface ConfirmProps { open: boolean; title: string; text: string; confirm: string; onClose: () => void; onConfirm: () => void }

function Confirm({ open, title, text, confirm, onClose, onConfirm }: ConfirmProps) {
  const t = useTranslations('vdi')

  return (
    <Dialog open={open} onClose={onClose} maxWidth='xs' fullWidth>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}><Typography variant='body2'>{text}</Typography></DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button color='error' variant='contained' onClick={() => { onConfirm(); onClose() }}>{confirm}</Button>
      </DialogActions>
    </Dialog>
  )
}

type DialogKind = TemplateAction['id'] | 'version' | 'deleteVersion' | 'update' | 'cancelUpdate'
/** What a dialog is about. */
interface About { template: VdiTemplateRow | null; version?: VdiTemplateVersion; pool?: VdiTemplatePool }

/** The templates of the VDI. Nothing is asked for somebody who does not administer it. */
export function useTemplates(enabled: boolean) {
  const [every, setEvery] = useState(30_000)
  const templates = useSWRFetch<{ data: VdiTemplateRow[] }>(enabled ? TEMPLATES : null, { refreshInterval: every })
  // Followed closely while something of it goes on.
  const next = templates.data?.data.some(isMoving) ? 5_000 : 30_000
  if (next !== every) setEvery(next)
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
  /** What it is about stays while the dialog fades out. */
  const [dialog, setDialog] = useState<About & { open: DialogKind | null }>({ open: null, template: null })
  const closeDialog = () => setDialog(d => ({ ...d, open: null }))
  const { template, version } = dialog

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

  const prepareVersion = async ({ templateId }: VdiTemplateRow, body: TemplateVersionBody) => {
    const r = await vdiSend(`${TEMPLATES}/${templateId}/versions`, 'POST', body)
    await templates.mutate()
    return r.ok === false ? { code: r.code, violations: r.violations } : null
  }

  const update = async (pool: VdiTemplatePool, body: PoolUpdateBody) => {
    const r = await vdiSend(updateUrl(pool), 'POST', body)
    await templates.mutate()
    return r.ok === false ? r.code : null
  }

  const edit = async ({ templateId }: VdiTemplateRow, patch: TemplatePatch) => {
    const r = await vdiSend(`${TEMPLATES}/${templateId}`, 'PATCH', patch)
    await templates.mutate()
    return r.ok === false ? { code: r.code, violations: r.violations } : null
  }

  /** A template, one of its versions, or the update of a pool. */
  const remove = async (url: string) => {
    const r = await vdiSend(url, 'DELETE')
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
  /** What is planned and not begun is given up at once: nothing was replaced. */
  const versionText = (v: VdiTemplateVersion | undefined) => {
    if (v?.step !== 'done' || v.vmid === null) return t(copyText(v))
    // Its number may be the one of another VM by now.
    return v.presence === 'gone' ? t('templates.deleteVersionGone') : t('templates.deleteVersion', { name: v.name, vmid: v.vmid })
  }

  const cancelUpdate = (about: VdiTemplateRow, pool: VdiTemplatePool) =>
    pool.update?.state === 'scheduled' ? void remove(updateUrl(pool)) : setDialog({ open: 'cancelUpdate', template: about, pool })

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
          entryOf={x => ({ logo: <GuestOsLogo guestOs={x.system} size={22} />, title: x.name, subtitle: x.systemName ?? systemText(x.system), mark: <><BehindBadge template={x} /><TemplateState template={x} iconOnly /></> })}
          sheet={x => (
            <TemplateDetail
              template={x} actions={actionsOf(x)} onNewVersion={() => setDialog({ open: 'version', template: x })}
              onDeleteVersion={v => setDialog({ open: 'deleteVersion', template: x, version: v })}
              onUpdate={pool => setDialog({ open: 'update', template: x, pool })} onCancel={pool => cancelUpdate(x, pool)}
            />
          )}
          table={open => <TemplatesTable templates={list} actionsOf={actionsOf} onOpen={open} />}
        />
      )}

      <TemplateBuildDialog open={preparing} options={options.data?.data ?? null} onClose={() => setPreparing(false)} onSubmit={prepare} />
      <TemplateEditDialog open={dialog.open === 'edit'} template={template} onClose={closeDialog} onSubmit={edit} />
      <PoolDialog
        open={dialog.open === 'pool'} options={options.data?.data ?? null} reading={options.isValidating} onClose={closeDialog} onSubmit={createPool}
        template={template && template.vmid !== null ? { connectionId: template.connectionId, vdcId: template.vdcId, vmid: template.vmid, server: template.system === 'windows_server' } : null}
      />
      <TemplateVersionDialog open={dialog.open === 'version'} template={template} onClose={closeDialog} onSubmit={prepareVersion} />
      <PoolUpdateDialog open={dialog.open === 'update'} template={template} pool={dialog.pool ?? null} onClose={closeDialog} onSubmit={update} />
      <Confirm
        open={dialog.open === 'delete'} title={template ? t('templates.deleteTitle', { name: template.name }) : ''}
        text={t(template?.version != null ? 'templates.deleteTemplate' : copyText(template?.build))} confirm={t('templates.delete')}
        onClose={closeDialog} onConfirm={() => remove(`${TEMPLATES}/${template!.templateId}`)}
      />
      <Confirm
        open={dialog.open === 'deleteVersion'} title={template && version ? t('templates.deleteVersionTitle', { version: version.version, name: template.name }) : ''}
        text={versionText(version)} confirm={t('templates.delete')}
        onClose={closeDialog} onConfirm={() => remove(`${BUILDS}/${version!.id}`)}
      />
      <Confirm
        open={dialog.open === 'cancelUpdate'} title={t('templates.updates.cancelOf', { name: dialog.pool?.name ?? '' })}
        text={t('templates.updates.cancelText')} confirm={t('templates.updates.confirmCancel')}
        onClose={closeDialog} onConfirm={() => remove(updateUrl(dialog.pool!))}
      />
    </Box>
  )
}
