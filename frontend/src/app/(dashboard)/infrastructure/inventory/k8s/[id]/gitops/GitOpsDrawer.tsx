'use client'
import { useEffect, useState } from 'react'
import {
  Alert, Box, Button, Chip, Drawer, IconButton, Tab, Table, TableBody, TableCell, TableHead,
  TablePagination, TableRow, Tabs, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { KindIcon } from '../KindIcon'
import { healthColor, objectPath, readErrorKey, syncColor, type GitOpsAction, type GitOpsDetail, type GitOpsRow } from './gitopsUi'
import { ToolLogo } from './ToolLogo'
import { ACTION_ICON, GitOpsActionDialog } from './GitOpsActionDialog'
import { Line } from '../SummaryLine'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SIDE_PANEL_ACTIONS, sidePanelSlots } from '../sidePanel'

const RESOURCE_PAGE = 25

type Loaded = { state: 'loading' } | { state: 'error'; code: string } | { state: 'ready'; detail: GitOpsDetail }

function useDetail(clusterId: string, row: GitOpsRow, tick: number): Loaded {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  useEffect(() => {
    const ac = new AbortController()
    fetch(objectPath(clusterId, row), { signal: ac.signal })
      .then(async res => {
        const json = await res.json().catch(() => null)
        setLoaded(res.ok && json ? { state: 'ready', detail: json } : { state: 'error', code: json?.error ?? 'unreachable' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ state: 'error', code: 'unreachable' }) })
    return () => ac.abort()
  }, [clusterId, row, tick])
  return loaded
}

/** One Argo CD or Flux object: where it comes from, its state, what it manages, and the sync, suspend and resume actions. */
export function GitOpsDrawer({
  clusterId, row, canManage, onClose, onChanged,
}: {
  clusterId: string
  row: GitOpsRow | null
  canManage: boolean
  onClose: () => void
  onChanged: () => void
}) {
  return (
    <Drawer
      anchor="right"
      open={!!row}
      onClose={onClose}
      slotProps={sidePanelSlots(760)}
    >
      {row && <ObjectDetail key={`${row.kind}/${row.namespace}/${row.name}`} clusterId={clusterId} listed={row} canManage={canManage} onClose={onClose} onChanged={onChanged} />}
    </Drawer>
  )
}

function ObjectDetail({ clusterId, listed, canManage, onClose, onChanged }: {
  clusterId: string
  listed: GitOpsRow
  canManage: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const t = useTranslations('kubernetes.gitops')
  const [tick, setTick] = useState(0)
  const [action, setAction] = useState<GitOpsAction | null>(null)
  const loaded = useDetail(clusterId, listed, tick)
  const detail = loaded.state === 'ready' ? loaded.detail : null
  // The list resolved a Flux source reference to its repository URL (it read the GitRepositories); one object alone cannot.
  const row = detail ? { ...detail.row, source: listed.source ?? detail.row.source } : listed

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <ToolLogo tool={row.tool} size={22} />
        <Typography variant="h6" sx={{ fontSize: '1.05rem', fontWeight: 600 }} noWrap>{row.name}</Typography>
        <Chip size="small" label={t(`kind.${row.kind}`)} />
        <Chip size="small" icon={<i className="ri-stack-line" />} label={row.namespace} />
        {row.sync !== 'none' && <Chip size="small" variant="outlined" color={syncColor(row.sync)} label={t(`sync.${row.sync}`)} />}
        {row.health !== 'none' && <Chip size="small" variant="outlined" color={healthColor(row.health)} label={t(`health.${row.health}`)} />}
        <Box sx={{ flex: 1 }} />
        <IconButton size="small" onClick={onClose} aria-label={t('close')}><i className="ri-close-line" /></IconButton>
      </Box>
      {canManage && row.actions.length > 0 && (
        <Box data-actions sx={SIDE_PANEL_ACTIONS}>
          {row.actions.map(a => (
            <Button key={a} size="small" variant="outlined" startIcon={<i className={ACTION_ICON[a]} />} onClick={() => setAction(a)}>
              {t(`action.${a}.button`)}
            </Button>
          ))}
        </Box>
      )}

      <Summary row={row} />
      {row.message && (
        <Alert severity={row.health === 'degraded' || row.sync === 'failed' ? 'error' : 'warning'} sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {row.message}
        </Alert>
      )}

      {loaded.state === 'loading' && <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><K8sSpinner size={22} /></Box>}
      {loaded.state === 'error' && <Alert severity="error">{t(`error.${readErrorKey(loaded.code)}`)}</Alert>}
      {detail && <DetailTabs detail={detail} />}

      {action && (
        <GitOpsActionDialog
          clusterId={clusterId}
          row={row}
          action={action}
          onClose={() => setAction(null)}
          onDone={() => { setTick(n => n + 1); onChanged() }}
        />
      )}
    </Box>
  )
}

/** One line per fact, labels aligned. */
function Summary({ row }: { row: GitOpsRow }) {
  const t = useTranslations('kubernetes.gitops')
  let autoSync: string | null = null
  if (row.kind === 'Application') {
    let state = 'off'
    if (row.autoSync) state = 'on'
    else if (row.suspended) state = 'suspended'
    autoSync = t(`autoSync.${state}`)
  }
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column' }}>
      {row.source && <Line icon="ri-git-repository-line" label={t('col.source')}><Typography variant="body2" noWrap title={row.source}>{row.source}</Typography></Line>}
      {row.path && <Line icon="ri-folder-3-line" label={t(row.kind === 'HelmRelease' ? 'chart' : 'path')}><Typography variant="body2" noWrap>{row.path}</Typography></Line>}
      {row.targetRevision && <Line icon="ri-git-branch-line" label={t('targetRevision')}><Typography variant="body2">{row.targetRevision}</Typography></Line>}
      {row.revision && <Line icon="ri-git-commit-line" label={t('col.revision')}><Typography variant="body2">{row.revision}</Typography></Line>}
      {row.destination && <Line icon="ri-focus-3-line" label={t('destination')}><Typography variant="body2">{row.destination}</Typography></Line>}
      {autoSync && <Line icon="ri-loop-right-line" label={t('autoSync.label')}><Typography variant="body2">{autoSync}</Typography></Line>}
      {row.count !== undefined && <Line icon="ri-apps-line" label={t('applications')}><Typography variant="body2">{row.count}</Typography></Line>}
      {row.updatedAt && (
        <Line icon="ri-time-line" label={t('col.updated')}>
          <Tooltip title={new Date(row.updatedAt).toLocaleString()}><Typography variant="body2" component="span">{relativeAge(row.updatedAt)}</Typography></Tooltip>
        </Line>
      )}
    </Box>
  )
}

type TabName = 'resources' | 'conditions' | 'history' | 'repos' | 'destinations'

function tabsOf(d: GitOpsDetail): { name: TabName; count: number }[] {
  if (d.row.kind === 'AppProject') {
    return [{ name: 'repos', count: d.sourceRepos?.length ?? 0 }, { name: 'destinations', count: d.destinations?.length ?? 0 }]
  }
  const tabs: { name: TabName; count: number }[] = []
  if (d.row.kind !== 'GitRepository') tabs.push({ name: 'resources', count: d.resources.length })
  tabs.push({ name: 'conditions', count: d.conditions.length })
  if (d.row.kind === 'Application' || d.row.kind === 'Kustomization' || d.row.kind === 'HelmRelease') tabs.push({ name: 'history', count: d.history.length })
  return tabs
}

function DetailTabs({ detail }: { detail: GitOpsDetail }) {
  const t = useTranslations('kubernetes.gitops')
  const pager = usePaginationLabels()
  const tabs = tabsOf(detail)
  const [tab, setTab] = useState<TabName>(tabs[0].name)
  const [page, setPage] = useState(0)
  const resources = detail.resources.slice(page * RESOURCE_PAGE, (page + 1) * RESOURCE_PAGE)
  const projectList = (tab === 'repos' ? detail.sourceRepos : detail.destinations) ?? []
  const empty = <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>{t('none')}</Typography>

  return (
    <>
      <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ minHeight: 36, '& .MuiTab-root': { minHeight: 36 } }}>
        {tabs.map(x => <Tab key={x.name} value={x.name} label={t(`tab.${x.name}`) + ` (${x.count})`} />)}
      </Tabs>
      <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {tab === 'resources' && (detail.resources.length === 0 ? empty : (
          <>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell sx={{ width: 36 }} />
                  <TableCell>{t('col.name')}</TableCell>
                  <TableCell>{t('col.kind')}</TableCell>
                  <TableCell>{t('col.namespace')}</TableCell>
                  {detail.row.tool === 'argocd' && <TableCell>{t('col.sync')}</TableCell>}
                  {detail.row.tool === 'argocd' && <TableCell>{t('col.health')}</TableCell>}
                </TableRow>
              </TableHead>
              <TableBody>
                {resources.map(r => {
                  const def = kindByApiKind(r.kind.toLowerCase())
                  return (
                    <TableRow key={`${r.kind}/${r.namespace ?? ''}/${r.name}`}>
                      <TableCell><KindIcon icon={def?.icon ?? 'ri-file-code-line'} iconImg={def?.iconImg} size={16} /></TableCell>
                      <TableCell sx={{ fontWeight: 600 }}>{r.name}</TableCell>
                      <TableCell>{r.kind}</TableCell>
                      <TableCell>{r.namespace ?? ''}</TableCell>
                      {detail.row.tool === 'argocd' && <TableCell>{r.sync ?? ''}</TableCell>}
                      {detail.row.tool === 'argocd' && <TableCell>{r.health ?? ''}</TableCell>}
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            {detail.resources.length > RESOURCE_PAGE && (
              <TablePagination
            {...pager}
                component="div"
                count={detail.resources.length}
                page={page}
                onPageChange={(_, p) => setPage(p)}
                rowsPerPage={RESOURCE_PAGE}
                rowsPerPageOptions={[RESOURCE_PAGE]}
              />
            )}
          </>
        ))}
        {tab === 'conditions' && (detail.conditions.length === 0 ? empty : (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 36 }} />
                <TableCell>{t('condition.type')}</TableCell>
                <TableCell>{t('condition.status')}</TableCell>
                <TableCell>{t('condition.reason')}</TableCell>
                <TableCell>{t('condition.message')}</TableCell>
                <TableCell>{t('col.updated')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {detail.conditions.map(c => (
                <TableRow key={c.type}>
                  <TableCell><i className="ri-checkbox-circle-line" style={{ fontSize: 16, opacity: 0.8 }} /></TableCell>
                  <TableCell sx={{ fontWeight: 600 }}>{c.type}</TableCell>
                  <TableCell>{c.status ?? ''}</TableCell>
                  <TableCell>{c.reason ?? ''}</TableCell>
                  <TableCell sx={{ wordBreak: 'break-word' }}>{c.message ?? ''}</TableCell>
                  <TableCell>{c.at ? relativeAge(c.at) : ''}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ))}
        {tab === 'history' && (detail.history.length === 0 ? empty : (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 36 }} />
                <TableCell>{t('col.revision')}</TableCell>
                <TableCell>{t('history.at')}</TableCell>
                <TableCell>{t(detail.row.tool === 'argocd' ? 'history.by' : 'condition.status')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {detail.history.map((h, i) => (
                <TableRow key={`${h.revision}-${h.at ?? i}`}>
                  <TableCell><i className="ri-git-commit-line" style={{ fontSize: 16, opacity: 0.8 }} /></TableCell>
                  <TableCell sx={{ fontWeight: 600 }}>{h.revision}</TableCell>
                  <TableCell>{h.at ? new Date(h.at).toLocaleString() : ''}</TableCell>
                  <TableCell>{h.by === 'automated' ? t('history.automated') : (h.by ?? h.status ?? '')}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ))}
        {(tab === 'repos' || tab === 'destinations') && (
          projectList.length === 0 ? empty : (
            <Table size="small">
              <TableBody>
                {projectList.map(v => (
                  <TableRow key={v}>
                    <TableCell sx={{ width: 36 }}><i className={tab === 'repos' ? 'ri-git-repository-line' : 'ri-focus-3-line'} style={{ fontSize: 16, opacity: 0.8 }} /></TableCell>
                    <TableCell>{v}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )
        )}
      </Box>
    </>
  )
}
