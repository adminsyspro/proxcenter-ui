'use client'

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, Card, CardContent, FormControlLabel, MenuItem, Switch, Tab, Tabs, TextField, Typography } from '@mui/material'

import { usePageTitle } from '@/contexts/PageTitleContext'
import { useTenant } from '@/contexts/TenantContext'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import { SERVER_LIMIT_MS, vdiSend } from './api'
import AppsTab from './AppsTab'
import DesktopsTable, { type DesktopAction } from './DesktopsTable'
import type { DomainBody, DomainRefusal, DomainTestBody, DomainTestResult } from './DomainDialog'
import EntitlementsList from './EntitlementsList'
import ListState, { listOf } from './ListState'
import PoolDialog, { type PoolBody } from './PoolDialog'
import type { PairResult, PortalBody } from './PortalDialog'
import type { PortalSettingsBody } from './PortalSettingsDialog'
import PortalsTab from './PortalsTab'
import PoolsTable from './PoolsTable'
import type { RealmCreateBody, RealmPatchBody } from './RealmDialog'
import RealmsList from './RealmsList'
import ServersTable from './ServersTable'
import SessionDialog from './SessionDialog'
import SessionsTable from './SessionsTable'
import TemplateBuildDialog, { type TemplateBuildBody } from './TemplateBuildDialog'
import TemplateBuildsList from './TemplateBuildsList'
import type { TenantNetworksResult } from './TenantNetworksCard'
import VdiOverview, { type VdiOverviewTarget } from './VdiOverview'
import { RefusalText } from './PortalFields'
import { machineOf, SMALL_SELECT_SX, vdiErrorText, type VdiBrokerState, type VdiDesktopRow, type VdiDomainRow, type VdiEntitlementRow, type VdiMachine, type VdiOptions, type VdiOverviewData, type VdiPoolRow, type VdiPortalRow, type VdiRealmRow, type VdiServerSession, type VdiSessionRow, type VdiTemplateBuildRow, type VdiTenantNetworksRow } from './types'

/** The dialogs of a domain cannot be closed until the answer: past that, they say that nobody knows. */
const DOMAIN_LIMIT_MS = 30_000

type TabId = 'overview' | 'pools' | 'desktops' | 'apps' | 'entitlements' | 'sessions' | 'realms' | 'portals'
/** Every vdi.manage admin manages the realms of its own tenant; the provider chooses the tenant. */
const TABS: TabId[] = ['overview', 'pools', 'desktops', 'apps', 'entitlements', 'sessions', 'realms']
/** A portal is infrastructure that serves several tenants: only the provider tenant pairs and sees them. */
const PROVIDER_TABS: TabId[] = [...TABS, 'portals']

const TAB_ICONS: Record<TabId, string> = {
  overview: 'ri-dashboard-3-line',
  pools: 'ri-stack-line',
  desktops: 'ri-computer-line',
  apps: 'ri-apps-2-line',
  entitlements: 'ri-shield-user-line',
  sessions: 'ri-history-line',
  realms: 'ri-team-line',
  portals: 'ri-door-open-line',
}

/** VDI administration (roadmap#285): pools, their desktops, entitlements, sessions and realms, in the caller's tenant. */
export default function VdiAdmin() {
  const t = useTranslations('vdi')
  const { setPageInfo } = usePageTitle()
  const { isProvider, currentTenant, availableTenants } = useTenant()
  const [tab, setTab] = useState<TabId>('overview')
  const [error, setError] = useState<{ code: string; about?: VdiMachine } | null>(null)
  /** What the last pool save answered besides the pool: the keys of the texts. */
  const [warnings, setWarnings] = useState<string[]>([])
  const [dialog, setDialog] = useState<{ open: boolean; pool: VdiPoolRow | null }>({ open: false, pool: null })
  /** The tab of the applications has its own: it only offers some of the pools. */
  const [chosenPool, setChosenPool] = useState({ apps: '', others: '' })
  const [openOnly, setOpenOnly] = useState(false)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [sessionId, setSessionId] = useState<string | null>(null)

  useEffect(() => {
    setPageInfo(t('page.title'), t('page.subtitle'), 'ri-computer-line')
    return () => setPageInfo('', '', '')
  }, [setPageInfo, t])

  const pools = useSWRFetch<{ data: VdiPoolRow[] }>('/api/v1/vdi/pools', { refreshInterval: 15_000 })
  const options = useSWRFetch<{ data: VdiOptions }>('/api/v1/vdi/options')
  const poolList = pools.data?.data ?? []
  /** Those the tab is about. */
  const poolChoices = tab === 'apps' ? poolList.filter(p => p.type === 'apps') : poolList
  const choice = tab === 'apps' ? 'apps' : 'others'
  const setPoolId = (id: string, of: keyof typeof chosenPool = choice) => setChosenPool(cur => ({ ...cur, [of]: id }))
  const pool = poolChoices.find(p => p.id === chosenPool[choice]) ?? poolChoices[0] ?? null
  const poolId = pool?.id ?? ''

  // The first pool, once shown, stays the chosen one when another comes before it.
  if (pool && pool.id !== chosenPool[choice]) setPoolId(pool.id)

  const [preparing, setPreparing] = useState(false)
  const builds = useSWRFetch<{ data: VdiTemplateBuildRow[] }>(tab === 'pools' ? '/api/v1/vdi/template-builds' : null, { refreshInterval: 30_000 })
  // A finished build is a new template to choose in the pool form.
  const doneCount = builds.data?.data.filter(b => b.step === 'done').length
  const doneSeen = useRef<number | undefined>(undefined)
  const refreshOptions = options.mutate

  useEffect(() => {
    if (doneCount === undefined) return
    if (doneSeen.current !== undefined && doneCount > doneSeen.current) void refreshOptions()
    doneSeen.current = doneCount
  }, [doneCount, refreshOptions])

  const overview = useSWRFetch<{ data: VdiOverviewData }>(tab === 'overview' ? '/api/v1/vdi/overview' : null, { refreshInterval: 30_000 })
  const desktops = useSWRFetch<{ data: VdiDesktopRow[] }>(tab === 'desktops' && poolId ? `/api/v1/vdi/pools/${poolId}/desktops` : null, { refreshInterval: 10_000 })
  const entitlements = useSWRFetch<{ data: VdiEntitlementRow[] }>(tab === 'entitlements' && pool && pool.type !== 'apps' ? `/api/v1/vdi/pools/${poolId}/entitlements` : null)
  const sessions = useSWRFetch<{ data: VdiSessionRow[]; total: number }>(
    tab === 'sessions' ? `/api/v1/vdi/sessions?page=${page}&pageSize=${pageSize}${openOnly ? '&open=1' : ''}` : null,
    { refreshInterval: 15_000 },
  )

  const portalsOn = tab === 'portals' && isProvider
  const [realmTenant, setRealmTenant] = useState('')
  const realmTenantId = (isProvider && realmTenant) || currentTenant?.id || 'default'
  const portals = useSWRFetch<{ data: VdiPortalRow[] }>(portalsOn ? '/api/v1/vdi/portals' : null, { refreshInterval: 15_000 })
  const broker = useSWRFetch<{ data: VdiBrokerState }>(portalsOn ? '/api/v1/vdi/broker' : null, { refreshInterval: 15_000 })
  // A tenant admin's realms are its tenant's (the API decides): only the provider names one.
  const realms = useSWRFetch<{ data: VdiRealmRow[] }>(
    tab === 'realms' ? `/api/v1/vdi/realms${isProvider ? `?tenantId=${encodeURIComponent(realmTenantId)}` : ''}` : null,
  )
  // A portal serves realms of any tenant.
  const allRealms = useSWRFetch<{ data: VdiRealmRow[] }>(portalsOn ? '/api/v1/vdi/realms?allTenants=1' : null, { refreshInterval: 15_000 })
  const tenantNetworks = useSWRFetch<{ data: VdiTenantNetworksRow[] }>(portalsOn ? '/api/v1/vdi/tenant-networks' : null, { refreshInterval: 30_000 })
  const domains = useSWRFetch<{ data: VdiDomainRow[] }>(portalsOn ? '/api/v1/vdi/domains' : null, { refreshInterval: 30_000 })
  const ownTenant = currentTenant ? [{ id: currentTenant.id, name: currentTenant.name }] : []
  const tenantChoices = isProvider && availableTenants.length > 0 ? availableTenants.map(x => ({ id: x.id, name: x.name })) : ownTenant

  useEffect(() => {
    if (!isProvider && tab === 'portals') setTab('pools')
  }, [isProvider, tab])

  const navigate = (target: VdiOverviewTarget, id?: string) => {
    if (id) setPoolId(id, 'others')
    if (target === 'sessions') { setOpenOnly(true); setPage(1) }
    setTab(target)
  }

  const report = (r: { ok: boolean; code?: string }, about?: VdiMachine) => setError(r.ok ? null : { code: (r as { code: string }).code, about })

  const savePool = async (body: PoolBody) => {
    const r = dialog.pool
      ? await vdiSend(`/api/v1/vdi/pools/${dialog.pool.id}`, 'PATCH', body)
      : await vdiSend('/api/v1/vdi/pools', 'POST', body)
    if (r.ok === false) {
      // The dialog keeps what was typed; opening it again starts from what is stored now.
      if (r.code === 'pool_changed' || r.code === 'pool_has_desktops') await pools.mutate()
      // A loan ended since the choices were read.
      if (r.code === 'domain_not_found') await options.mutate()
      return r.code
    }
    const apps = (dialog.pool ?? body).type === 'apps'
    setWarnings((r.data?.warnings ?? []).map((w: string) => `${apps ? 'servers.warnings' : 'pools'}.${w}`))
    await pools.mutate()
    return null
  }

  const deletePool = async (p: VdiPoolRow, force?: boolean) => {
    const r = await vdiSend(`/api/v1/vdi/pools/${p.id}${force ? '?force=1' : ''}`, 'DELETE', undefined, SERVER_LIMIT_MS)
    const code = r.ok === false ? r.code : null
    // The dialog asks once more by itself.
    if (code !== 'server_has_sessions' && code !== 'server_silent') report(r, machineOf(p))
    await pools.mutate()
    return code
  }

  const prepareTemplate = async (body: TemplateBuildBody) => {
    const r = await vdiSend('/api/v1/vdi/template-builds', 'POST', body)
    await builds.mutate()
    return r.ok === false ? { code: r.code, violations: r.violations } : null
  }

  const deleteBuild = async (b: VdiTemplateBuildRow) => {
    report(await vdiSend(`/api/v1/vdi/template-builds/${b.id}`, 'DELETE'))
    await builds.mutate()
  }

  const saveTenantNetworks = async (tenantId: string, networks: string[]): Promise<TenantNetworksResult> => {
    const r = await vdiSend('/api/v1/vdi/tenant-networks', 'PUT', { tenantId, networks })
    if (r.ok === false) return { ok: false, code: r.code }
    await tenantNetworks.mutate()
    return { ok: true, outsidePools: r.data?.outsidePools ?? [] }
  }

  // The choices of the pool form follow. Nobody waits for them: the dialog has its answer.
  // After a refusal too: what is stored may have changed since it was read.
  const refreshDomains = () => {
    void domains.mutate()
    void options.mutate()
  }

  const domainActions = {
    onSave: async (domain: VdiDomainRow | null, body: DomainBody): Promise<DomainRefusal | null> => {
      const r = await (domain ? vdiSend(`/api/v1/vdi/domains/${domain.id}`, 'PATCH', body, DOMAIN_LIMIT_MS) : vdiSend('/api/v1/vdi/domains', 'POST', body, DOMAIN_LIMIT_MS))
      refreshDomains()
      return r.ok === false ? r : null
    },
    onTest: async (body: DomainTestBody): Promise<DomainTestResult> => {
      const r = await vdiSend('/api/v1/vdi/domains/test', 'POST', body)
      if (r.ok) return { ok: true, report: r.data }
      refreshDomains()
      return r as { ok: false; code: string }
    },
    onDelete: async (domain: VdiDomainRow): Promise<DomainRefusal | null> => {
      const r = await vdiSend(`/api/v1/vdi/domains/${domain.id}`, 'DELETE', undefined, DOMAIN_LIMIT_MS)
      refreshDomains()
      return r.ok === false ? r : null
    },
  }

  const forgetComputers = async (ofPoolId: string, desktopIds: string[]) => {
    report(await vdiSend(`/api/v1/vdi/pools/${ofPoolId}/desktops`, 'POST', { action: 'forget', desktopIds }), machineOf(poolList.find(p => p.id === ofPoolId)))
    await Promise.all([desktops.mutate(), pools.mutate()])
  }

  const desktopAction = async (d: VdiDesktopRow, action: DesktopAction, vdiUserId?: string) => {
    if (action === 'forget') return forgetComputers(d.poolId, [d.id])
    report(await vdiSend(`/api/v1/vdi/pools/${d.poolId}/desktops`, 'POST', { action, desktopId: d.id, ...(vdiUserId ? { vdiUserId } : {}) }))
    await Promise.all([desktops.mutate(), pools.mutate()])
  }

  /** What is asked of an application server. The lists are read again whatever the answer: nobody knows what came of the call after some of them. */
  const askServer = async (url: string, method: 'POST' | 'DELETE', body: unknown): Promise<string | null> => {
    const r = await vdiSend(url, method, body, SERVER_LIMIT_MS)
    await Promise.all([desktops.mutate(), pools.mutate()])
    if (r.ok === false) return r.code
    // What the page said of an earlier refusal no longer holds.
    setError(null)
    return null
  }

  const serverActions = {
    onMaintenance: async (s: VdiDesktopRow, on: boolean) => {
      const code = await askServer(`/api/v1/vdi/pools/${s.poolId}/desktops`, 'POST', { action: 'maintenance', desktopId: s.id, on })
      if (code) setError({ code, about: 'server' })
    },
    onRemove: (s: VdiDesktopRow, action: 'retry' | 'delete', force: boolean) =>
      askServer(`/api/v1/vdi/pools/${s.poolId}/desktops`, 'POST', { action, desktopId: s.id, ...(force && { force: true }) }),
    onCloseSession: (s: VdiDesktopRow, { id, sid }: VdiServerSession) => askServer(`/api/v1/vdi/pools/${s.poolId}/desktops/${s.id}/sessions`, 'DELETE', { id, sid }),
    onForget: (s: VdiDesktopRow) => void forgetComputers(s.poolId, [s.id]),
  }

  const pairPortal = async (body: PortalBody): Promise<PairResult> => {
    const r = await vdiSend('/api/v1/vdi/portals', 'POST', body)
    if (r.ok === false) return r
    await Promise.all([portals.mutate(), broker.mutate()])
    return { ok: true, portal: r.data as VdiPortalRow }
  }

  const createRealm = async (body: RealmCreateBody) => {
    const r = await vdiSend('/api/v1/vdi/realms', 'POST', isProvider ? { ...body, tenantId: realmTenantId } : body)
    await realms.mutate()
    return r.ok ? null : (r as { code: string }).code
  }

  const updateRealm = async (realm: VdiRealmRow, body: RealmPatchBody) => {
    const r = await vdiSend(`/api/v1/vdi/realms/${realm.id}`, 'PATCH', body)
    await realms.mutate()
    return r.ok ? null : (r as { code: string }).code
  }

  const deleteRealm = async (realm: VdiRealmRow) => {
    const r = await vdiSend(`/api/v1/vdi/realms/${realm.id}`, 'DELETE')
    await realms.mutate()
    return r.ok ? null : (r as { code: string }).code
  }

  const savePortalSettings = async (p: VdiPortalRow, body: PortalSettingsBody) => {
    const r = await vdiSend(`/api/v1/vdi/portals/${p.id}`, 'PATCH', body)
    await portals.mutate()
    return r.ok ? null : (r as { code: string }).code
  }

  const togglePortal = async (p: VdiPortalRow) => {
    report(await vdiSend(`/api/v1/vdi/portals/${p.id}`, 'PATCH', { enabled: !p.enabled }))
    await portals.mutate()
  }

  const revokePortal = async (p: VdiPortalRow) => {
    report(await vdiSend(`/api/v1/vdi/portals/${p.id}`, 'DELETE'))
    await portals.mutate()
  }

  const poolPicker = (
    <TextField select size='small' sx={{ ...SMALL_SELECT_SX, minWidth: 240 }} label={t('common.pool')} value={poolId} onChange={e => setPoolId(e.target.value)}>
      {poolChoices.map(p => <MenuItem key={p.id} value={p.id}>{p.name}</MenuItem>)}
    </TextField>
  )

  const poolsState = listOf(pools)
  const desktopList = listOf(desktops)
  const sessionList = listOf(sessions)

  /** A tab about the chosen pool. The key starts it afresh for another one: no row, page or dialog of the former. */
  const ofPool = (content: (p: VdiPoolRow) => ReactNode) => {
    if (typeof poolsState === 'string') return <ListState state={poolsState} />
    if (!pool) return <Alert severity='info'>{t(tab === 'apps' ? 'apps.noPool' : 'common.noPool')}</Alert>
    return <Fragment key={pool.id}>{content(pool)}</Fragment>
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }} data-testid='vdi-admin'>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2 }}>
        <Tabs value={tab} onChange={(_e, v) => setTab(v)} variant='scrollable' allowScrollButtonsMobile sx={{ maxWidth: '100%' }}>
          {(isProvider ? PROVIDER_TABS : TABS).map(id => <Tab key={id} value={id} label={t(`tabs.${id}`)} icon={<i className={TAB_ICONS[id]} />} iconPosition='start' />)}
        </Tabs>
        <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 2 }}>
          {(tab === 'desktops' || tab === 'apps' || tab === 'entitlements') && poolChoices.length > 0 && poolPicker}
          {tab === 'sessions' && (
            <FormControlLabel control={<Switch size='small' checked={openOnly} onChange={e => { setOpenOnly(e.target.checked); setPage(1) }} />} label={t('sessions.openOnly')} />
          )}
          {tab === 'pools' && (
            <Button size='small' variant='outlined' startIcon={<i className='ri-windows-line' />} onClick={() => setPreparing(true)}>
              {t('templates.prepare')}
            </Button>
          )}
          {tab === 'pools' && (
            <Button size='small' variant='contained' startIcon={<i className='ri-add-line' />} onClick={() => setDialog({ open: true, pool: null })}>
              {t('pools.add')}
            </Button>
          )}
        </Box>
      </Box>

      {error && <Alert severity='error' onClose={() => setError(null)}><RefusalText {...error} /></Alert>}
      {warnings.map(w => (
        <Alert key={w} severity='warning' onClose={() => setWarnings(cur => cur.filter(x => x !== w))}>{t(w as any)}</Alert>
      ))}

      <Card variant='outlined'>
        <CardContent>
          {tab === 'overview' && (overview.data
            ? <VdiOverview overview={overview.data.data} onNavigate={navigate} onOpenSession={setSessionId} />
            : overview.error
              ? <Alert severity='error' data-testid='vdi-overview-error'>{t('overview.loadError')}</Alert>
              : <ListState state='loading' />)}
          {tab === 'pools' && (typeof poolsState === 'string'
            ? <ListState state={poolsState} />
            : <PoolsTable pools={poolsState} options={options.data?.data ?? null} onEdit={p => setDialog({ open: true, pool: p })} onDelete={deletePool} onForget={(p, ids) => void forgetComputers(p.id, ids)} />)}
          {tab === 'pools' && <TemplateBuildsList builds={listOf(builds)} onDelete={deleteBuild} />}
          {tab === 'desktops' && ofPool(p => {
            if (typeof desktopList === 'string') return <ListState state={desktopList} />
            if (p.type === 'apps') return <ServersTable pool={p} servers={desktopList} {...serverActions} />
            return <DesktopsTable desktops={desktopList} vdiUsers={options.data?.data.vdiUsers ?? []} onAction={desktopAction} rdp={p.protocols.includes('rdp')} onChanged={() => void desktops.mutate()} />
          })}
          {tab === 'apps' && ofPool(p => <AppsTab poolId={p.id} options={options.data?.data ?? null} />)}
          {tab === 'entitlements' && ofPool(p => (p.type === 'apps' ? (
            <Box sx={{ py: 4, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
              <Typography variant='body2' sx={{ textAlign: 'center', color: 'text.secondary' }}>{t('entitlements.perApplication')}</Typography>
              <Button size='small' variant='outlined' startIcon={<i className={TAB_ICONS.apps} />} onClick={() => { setPoolId(p.id, 'apps'); setTab('apps') }}>{t('tabs.apps')}</Button>
            </Box>
          ) : (
            <EntitlementsList
              name={p.name}
              empty={t('entitlements.empty')}
              entitlements={listOf(entitlements)}
              vdiUsers={options.data?.data.vdiUsers ?? []}
              realms={options.data?.data.realms ?? []}
              groupsByRealm={options.data?.data.groupsByRealm ?? {}}
              onAdd={async body => {
                const r = await vdiSend(`/api/v1/vdi/pools/${p.id}/entitlements`, 'POST', body, SERVER_LIMIT_MS)
                await entitlements.mutate()
                return r.ok === false ? vdiErrorText(t as any, r.code) : null
              }}
              onRemove={async e => {
                report(await vdiSend(`/api/v1/vdi/pools/${p.id}/entitlements?id=${encodeURIComponent(e.id)}`, 'DELETE'))
                await entitlements.mutate()
              }}
            />
          )))}
          {portalsOn && (
            <PortalsTab
              broker={broker.data?.data ?? null}
              portals={listOf(portals)}
              realms={listOf(allRealms)}
              onPair={pairPortal}
              onSettings={savePortalSettings}
              onToggle={togglePortal}
              onRevoke={revokePortal}
              tenantNetworks={listOf(tenantNetworks)}
              onTenantNetworks={saveTenantNetworks}
              domains={listOf(domains)}
              domainActions={domainActions}
            />
          )}
          {tab === 'realms' && (
            <RealmsList
              realms={listOf(realms)}
              tenants={tenantChoices}
              tenantId={realmTenantId}
              onTenant={setRealmTenant}
              onCreate={createRealm}
              onUpdate={updateRealm}
              onDelete={deleteRealm}
            />
          )}
          {tab === 'sessions' && (typeof sessionList === 'string' ? <ListState state={sessionList} /> : (
            <SessionsTable
              sessions={sessionList}
              total={sessions.data?.total ?? 0}
              page={page}
              pageSize={pageSize}
              onPage={setPage}
              onPageSize={s => { setPageSize(s); setPage(1) }}
              onOpen={setSessionId}
            />
          ))}
        </CardContent>
      </Card>

      <SessionDialog
        sessionId={sessionId}
        onClose={() => setSessionId(null)}
        onViewDesktop={id => { setSessionId(null); navigate('desktops', id) }}
        onChanged={() => { void sessions.mutate(); void overview.mutate() }}
      />

      <TemplateBuildDialog open={preparing} options={options.data?.data ?? null} onClose={() => setPreparing(false)} onSubmit={prepareTemplate} />

      <PoolDialog
        open={dialog.open}
        pool={dialog.pool}
        options={options.data?.data ?? null}
        // The pool stays while the dialog fades out: the form would turn into that of a new one.
        onClose={() => setDialog(d => ({ ...d, open: false }))}
        onSubmit={savePool}
      />
    </Box>
  )
}
