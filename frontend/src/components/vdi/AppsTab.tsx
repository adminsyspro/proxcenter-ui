'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button } from '@mui/material'

import { APPS_LIMITS } from '@/lib/vdi/appsPool'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import { SERVER_LIMIT_MS, vdiSend } from './api'
import AppDeleteDialog from './AppDeleteDialog'
import AppDialog, { type AppBody } from './AppDialog'
import AppEntitlementsDialog from './AppEntitlementsDialog'
import AppPicker, { type StartMenu } from './AppPicker'
import AppsTable from './AppsTable'
import ListState, { listOf } from './ListState'
import { RefusalText } from './PortalFields'
import type { VdiAppRow, VdiOptions, VdiProgram } from './types'

interface Props {
  poolId: string
  options: VdiOptions | null
}

type DialogState =
  | { kind: 'menu'; menu: StartMenu }
  | { kind: 'edit'; app: VdiAppRow | null }
  | { kind: 'delete'; app: VdiAppRow }
  | { kind: 'rights'; apps: Array<Pick<VdiAppRow, 'id' | 'name'>> }

/** The published applications of a pool (roadmap#285): picked in the Start menu of a server or typed, then given to somebody. To be keyed by pool. */
export default function AppsTab({ poolId, options }: Props) {
  const t = useTranslations('vdi')
  const url = `/api/v1/vdi/pools/${poolId}/apps`
  const list = useSWRFetch<{ data: VdiAppRow[] }>(url, { refreshInterval: 10_000 })
  const apps = listOf(list)
  const [error, setError] = useState<string | null>(null)
  // The last one opened, kept while it fades out. `opening` tells an answer whether it is still the one that asked.
  const [dialog, setDialog] = useState<(DialogState & { open: boolean; opening: number }) | null>(null)

  const show = (state: DialogState) => {
    const opening = (dialog?.opening ?? 0) + 1
    setDialog({ ...state, open: true, opening })
    return opening
  }
  const closeOf = (opening: number) => () => setDialog(d => (d?.opening === opening ? { ...d, open: false } : d))

  const readMenu = async (opening: number) => {
    const tell = (menu: StartMenu) => setDialog(d => (d?.opening === opening && d.kind === 'menu' ? { ...d, menu } : d))
    tell('loading')
    const r = await vdiSend(`${url}/read`, 'POST', {}, SERVER_LIMIT_MS)
    if (r.ok) return tell(r.data as VdiProgram[])
    // Nothing was changed: no list to look at before another try.
    tell({ code: r.ok === false && r.code !== 'no_answer' ? r.code : 'generic' })
  }

  /** Then asks who may open them: nobody sees an application without rights. */
  const publish = async (wanted: Array<AppBody & Partial<Pick<VdiProgram, 'identity' | 'icon'>>>): Promise<string | null> => {
    if (wanted.length > APPS_LIMITS.apps) return 'too_many_apps'
    const r = await vdiSend(url, 'POST', { apps: wanted }, SERVER_LIMIT_MS)
    // After a refusal too: what is there may have changed since it was read.
    await list.mutate()
    if (r.ok === false) return r.code
    show({ kind: 'rights', apps: (r.data as VdiAppRow[]).map(({ id, name }) => ({ id, name })) })
    return null
  }

  const change = async (app: VdiAppRow, body: Partial<AppBody> | { enabled: boolean }): Promise<string | null> => {
    const r = await vdiSend(`${url}/${app.id}`, 'PATCH', body, SERVER_LIMIT_MS)
    if (r.ok === false) {
      await list.mutate()
      return r.code
    }
    // The answer first: it holds even if the list cannot be read again.
    await list.mutate(cur => cur && { ...cur, data: cur.data.map(a => (a.id === app.id ? (r.data as VdiAppRow) : a)) })
    return null
  }

  const remove = async (app: VdiAppRow): Promise<string | null> => {
    const r = await vdiSend(`${url}/${app.id}`, 'DELETE', undefined, SERVER_LIMIT_MS)
    await list.mutate()
    // Somebody else has done it.
    return r.ok === false && r.code !== 'not_found' ? r.code : null
  }

  const enable = async (app: VdiAppRow, enabled: boolean) => {
    setError(null)
    const code = await change(app, { enabled })
    // One that went well says nothing of another that was refused meanwhile.
    if (code) setError(code)
  }

  const common = dialog && { open: dialog.open, onClose: closeOf(dialog.opening) }

  return (
    <>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 1, mb: 1 }}>
        <Button size='small' variant='outlined' startIcon={<i className='ri-add-line' />} onClick={() => show({ kind: 'edit', app: null })}>{t('apps.addByHand')}</Button>
        <Button size='small' variant='contained' startIcon={<i className='ri-apps-2-line' />} onClick={() => void readMenu(show({ kind: 'menu', menu: 'loading' }))}>{t('apps.read')}</Button>
      </Box>
      {error && <Alert severity='error' sx={{ mb: 1 }} onClose={() => setError(null)}><RefusalText code={error} about='app' /></Alert>}

      {typeof apps === 'string' ? <ListState state={apps} /> : (
        <AppsTable
          apps={apps}
          onEnable={enable}
          onRights={({ id, name }) => show({ kind: 'rights', apps: [{ id, name }] })}
          onEdit={app => show({ kind: 'edit', app })}
          onDelete={app => show({ kind: 'delete', app })}
        />
      )}

      {dialog?.kind === 'menu' && (
        <AppPicker
          key={dialog.opening} {...common!} menu={dialog.menu} taken={typeof apps === 'string' ? [] : apps.map(a => a.name)}
          onRetry={() => void readMenu(dialog.opening)}
          onPublish={programs => publish(programs.map(({ name, path, args, identity, icon }) => ({ name, path, args, identity, icon })))}
        />
      )}
      {dialog?.kind === 'edit' && (
        <AppDialog key={dialog.opening} {...common!} app={dialog.app} onSubmit={body => (dialog.app ? change(dialog.app, body) : publish([body as AppBody]))} />
      )}
      {dialog?.kind === 'delete' && <AppDeleteDialog key={dialog.opening} {...common!} name={dialog.app.name} onDelete={() => remove(dialog.app)} />}
      {dialog?.kind === 'rights' && <AppEntitlementsDialog key={dialog.opening} {...common!} url={url} apps={dialog.apps} options={options} onChanged={() => void list.mutate()} />}
    </>
  )
}
