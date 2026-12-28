'use client'

import { useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material'

import { SERVER_LIMIT_MS, vdiSend } from './api'
import EntitlementsList from './EntitlementsList'
import { vdiErrorText, type VdiAppRow, type VdiEntitlementRow, type VdiList, type VdiOptions } from './types'

type App = Pick<VdiAppRow, 'id' | 'name'>
type Answer = Awaited<ReturnType<typeof vdiSend>>
/** A right as one application has it. */
interface AppRight { app: App; row: VdiEntitlementRow }

interface Props {
  open: boolean
  /** The address of the applications of the pool. */
  url: string
  /** One, or those just published: they get the same rights, all at once. */
  apps: App[]
  options: Pick<VdiOptions, 'vdiUsers' | 'realms' | 'groupsByRealm'> | null
  onClose: () => void
  /** The rights were changed, or may have been. */
  onChanged: () => void
}

/** Whom a right is for, the same on every application. */
const whoOf = ({ vdiUserId, realmId, groupRef }: VdiEntitlementRow) => JSON.stringify(vdiUserId ? [vdiUserId] : [realmId, groupRef])

/** Who may open an application, or several at once (roadmap#285). To be keyed by opening. */
export default function AppEntitlementsDialog({ open, url, apps, options, onClose, onChanged }: Props) {
  const t = useTranslations('vdi')
  const [rights, setRights] = useState<VdiList<AppRight>>('loading')
  const [refusal, setRefusal] = useState<string | null>(null)
  const [removing, setRemoving] = useState(0)
  const lastRead = useRef(0)
  const several = apps.length > 1

  const send = (app: App, method: 'GET' | 'POST' | 'DELETE', query = '', body?: unknown) => vdiSend(`${url}/${app.id}/entitlements${query}`, method, body, SERVER_LIMIT_MS)

  const read = async () => {
    const turn = ++lastRead.current
    const answers = await Promise.all(apps.map(async app => ({ app, said: await send(app, 'GET') })))
    if (turn !== lastRead.current) return
    // One that was deleted meanwhile has none left.
    if (answers.some(({ said }) => said.ok === false && said.code !== 'not_found')) return setRights(cur => (typeof cur === 'string' ? 'error' : cur))
    setRights(answers.flatMap(({ app, said }) => (said.ok ? (said.data as VdiEntitlementRow[]).map(row => ({ app, row })) : [])))
  }

  // Once: the key starts another dialog afresh.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void read() }, [])

  /** By person or group, in the order they were given. */
  const byWho = new Map<string, AppRight[]>()
  for (const right of typeof rights === 'string' ? [] : rights) byWho.set(whoOf(right.row), [...(byWho.get(whoOf(right.row)) ?? []), right])
  const holders = (e: VdiEntitlementRow) => byWho.get(whoOf(e)) ?? []

  /** Why it was refused, and for which of the applications; null when it was not. */
  const refusalOf = (answers: Array<{ app: App; said: Answer }>): string | null => {
    const byCode = new Map<string, string[]>()
    for (const { app, said } of answers) if (said.ok === false) byCode.set(said.code, [...(byCode.get(said.code) ?? []), app.name])
    const lines = [...byCode].map(([code, names]) => {
      const error = vdiErrorText(t as any, code, 'app')
      return several ? t('apps.access.failed', { names: names.join(', '), error }) : error
    })
    return lines.length > 0 ? lines.join('\n') : null
  }

  const add = async (body: unknown) => {
    const answers = await Promise.all(apps.map(async app => ({ app, said: await send(app, 'POST', '', body) })))
    await read()
    onChanged()
    const already = answers.filter(({ said }) => said.ok === false && said.code === 'already_entitled')
    if (already.length === answers.length) return vdiErrorText(t as any, 'already_entitled')
    // Given again after one of them was refused: the others have it, which is what was asked.
    return refusalOf(answers.filter(a => !already.includes(a)))
  }

  const remove = async (e: VdiEntitlementRow) => {
    setRemoving(n => n + 1)
    setRefusal(null)
    const answers = await Promise.all(holders(e).map(async ({ app, row }) => ({ app, said: await send(app, 'DELETE', `?id=${encodeURIComponent(row.id)}`) })))
    await read()
    onChanged()
    setRemoving(n => n - 1)
    const why = refusalOf(answers.filter(({ said }) => !(said.ok === false && said.code === 'not_found')))
    // One that went well says nothing of another that was refused meanwhile.
    if (why) setRefusal(why)
  }

  const count = apps.length
  // Not before the answer: it is said here.
  const close = () => { if (removing === 0) onClose() }

  return (
    <Dialog open={open} onClose={close} maxWidth='sm' fullWidth aria-labelledby='vdi-app-rights'>
      <DialogTitle id='vdi-app-rights' sx={{ overflowWrap: 'anywhere' }}>{several ? t('apps.access.title', { count }) : t('apps.rightsOf', { name: apps[0].name })}</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {several && <Typography variant='body2' sx={{ overflowWrap: 'anywhere' }}>{apps.map(a => a.name).join(', ')}</Typography>}
        <Alert severity='info'>{t('apps.access.separation')}</Alert>
        {refusal && <Alert severity='error' sx={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{refusal}</Alert>}
        <div>
          <EntitlementsList
            name={several ? t('apps.access.several', { count }) : apps[0].name}
            empty={t('apps.access.empty', { count })}
            entitlements={typeof rights === 'string' ? rights : [...byWho.values()].map(([first]) => first.row)}
            vdiUsers={options?.vdiUsers ?? []}
            realms={options?.realms ?? []}
            groupsByRealm={options?.groupsByRealm ?? {}}
            // Some of them only: it is said which.
            noteOf={e => {
              const having = holders(e)
              return having.length < count ? having.map(r => r.app.name).join(', ') : null
            }}
            onAdd={add}
            onRemove={remove}
          />
        </div>
      </DialogContent>
      <DialogActions><Button onClick={close} disabled={removing > 0}>{t('common.close')}</Button></DialogActions>
    </Dialog>
  )
}
