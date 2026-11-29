'use client'
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert, Autocomplete, Box, Button, Card, CardContent, Chip, CircularProgress, Collapse, IconButton, LinearProgress,
  Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import RiskAcceptanceDialog, { type RiskAcceptanceTarget } from '../RiskAcceptanceDialog'
import { AuditCheckDetail } from './AuditCheckDetail'
import {
  CATEGORIES, CATEGORY_ICON, SEVERITY_COLOR, STATUS_COLOR, STATUS_ICON, isPerResource, scoreColor, sortChecks,
  type AuditCheck, type AuditView,
} from './k8sAuditUi'

type Cluster = { id: string; name: string; version?: string | null }

function statusTextColor(status: AuditCheck['status']): string {
  const color = STATUS_COLOR[status]
  return color === 'default' ? 'text.secondary' : `${color}.main`
}

const API = '/api/v1/compliance/kubernetes'
const KNOWN_ERRORS = new Set(['forbidden', 'auth_failed', 'unreachable', 'config'])

function Counter({ value, label, color }: { value: number; label: string; color?: string }) {
  return (
    <Box sx={{ textAlign: 'center', minWidth: 80 }}>
      <Typography variant="h5" fontWeight={700} sx={{ color }}>{value}</Typography>
      <Typography variant="caption" color="text.secondary">{label}</Typography>
    </Box>
  )
}

/** The Kubernetes audit of Compliance: one cluster's checks, score, frameworks and accepted risks. */
export default function KubernetesAuditTab({ initialClusterId }: { initialClusterId?: string | null }) {
  const t = useTranslations('compliance.kubernetes')
  const tc = useTranslations('compliance')
  const [clusters, setClusters] = useState<Cluster[] | null>(null)
  const [clusterId, setClusterId] = useState<string | null>(initialClusterId ?? null)
  const [view, setView] = useState<AuditView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [category, setCategory] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [acceptance, setAcceptance] = useState<RiskAcceptanceTarget | null>(null)

  useEffect(() => {
    fetch(API).then(async res => {
      const body = await res.json().catch(() => null)
      const list: Cluster[] = res.ok ? body?.clusters ?? [] : []
      setClusters(list)
      setClusterId(cur => cur ?? list[0]?.id ?? null)
      if (!res.ok) setError(KNOWN_ERRORS.has(body?.error) ? body.error : 'generic')
    }).catch(() => { setClusters([]); setError('generic') })
  }, [])

  const load = useCallback(async (id: string, refresh: boolean) => {
    setLoading(true)
    setError(null)
    const res = await fetch(`${API}/${encodeURIComponent(id)}${refresh ? '?refresh=1' : ''}`).catch(() => null)
    const body = await res?.json().catch(() => null)
    setLoading(false)
    if (res?.ok && body?.checks) { setView(body); return }
    setView(null)
    setError(KNOWN_ERRORS.has(body?.error) ? body.error : 'generic')
  }, [])

  // A change of cluster reads its audit; `load` sets its state once the answer is in.
  useEffect(() => {
    if (!clusterId) return
    queueMicrotask(() => { void load(clusterId, false) })
  }, [clusterId, load])

  const checks = useMemo(() => sortChecks(view?.checks ?? []).filter(c => !category || c.category === category), [view, category])
  const cluster = clusters?.find(c => c.id === clusterId) ?? null
  const toggle = (id: string) => setExpanded(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const openAcceptance = (check: AuditCheck) => setAcceptance({ id: check.id, name: t(`checks.${check.id}.name`), status: check.status })

  if (clusters !== null && clusters.length === 0 && !error) {
    return <Alert severity="info">{t('noCluster')}</Alert>
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', flexWrap: 'wrap' }}>
        <img src="/images/kubernetes-logo.svg" alt="" width={22} height={22} />
        <Autocomplete
          options={clusters ?? []}
          loading={clusters === null}
          getOptionLabel={(o: Cluster) => o.name}
          value={cluster}
          onChange={(_, v) => { setView(null); setExpanded(new Set()); setClusterId(v?.id ?? null) }}
          renderInput={params => <TextField {...params} label={t('selectCluster')} size="small" />}
          sx={{ minWidth: 280 }}
        />
        <Button
          variant="contained" disabled={!clusterId || loading}
          startIcon={loading ? <CircularProgress size={16} color="inherit" /> : <i className="ri-refresh-line" />}
          onClick={() => { if (clusterId) void load(clusterId, true) }}
        >
          {t('scan')}
        </Button>
        {view && <Typography variant="caption" color="text.secondary">{t('collectedAt', { time: new Date(view.collectedAt).toLocaleString() })}</Typography>}
      </Box>

      {error && <Alert severity="error">{t(`error.${error}`)}</Alert>}
      {view && view.truncated.length > 0 && <Alert severity="warning">{t('truncated', { lists: view.truncated.join(', ') })}</Alert>}
      {loading && !view && <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={24} /></Box>}

      {view && (
        <>
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
            <Card variant="outlined">
              <CardContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                <Typography variant="subtitle2" color="text.secondary">{t('score')}</Typography>
                <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
                  <Typography variant="h3" fontWeight={700} color={`${scoreColor(view.summary.score)}.main`}>{view.summary.score}%</Typography>
                  <Typography variant="body2" color="text.secondary">{view.cluster.name}</Typography>
                </Box>
                <LinearProgress variant="determinate" value={view.summary.score} color={scoreColor(view.summary.score)} sx={{ height: 6, borderRadius: 3 }} />
                <Box sx={{ display: 'flex', justifyContent: 'space-around', pt: 1 }}>
                  <Counter value={view.summary.passed} label={tc('statuses.pass')} color="var(--mui-palette-success-main)" />
                  <Counter value={view.summary.failed} label={tc('statuses.fail')} color="var(--mui-palette-error-main)" />
                  <Counter value={view.summary.warnings} label={tc('statuses.warning')} color="var(--mui-palette-warning-main)" />
                  <Counter value={view.summary.accepted} label={tc('statuses.accepted')} />
                  <Counter value={view.summary.critical} label={tc('criticalIssues')} />
                </Box>
              </CardContent>
            </Card>
            <Card variant="outlined">
              <CardContent sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <Typography variant="subtitle2" color="text.secondary">{t('frameworks')}</Typography>
                {view.frameworks.map(f => (
                  <Box key={f.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, minHeight: 28 }}>
                    <i className="ri-government-line" style={{ fontSize: 15, opacity: 0.7 }} />
                    <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }} noWrap>{f.name}</Typography>
                    <Chip size="small" color="success" variant="outlined" label={t('controlsSatisfied', { count: f.satisfied })} />
                    {f.partial > 0 && <Chip size="small" color="warning" variant="outlined" label={t('controlsPartial', { count: f.partial })} />}
                    {f.failed > 0 && <Chip size="small" color="error" variant="outlined" label={t('controlsFailed', { count: f.failed })} />}
                  </Box>
                ))}
                <Typography variant="caption" color="text.secondary">{t('frameworksHint')}</Typography>
              </CardContent>
            </Card>
          </Box>

          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            <Chip label={t('allCategories')} color={category ? 'default' : 'primary'} variant={category ? 'outlined' : 'filled'} onClick={() => setCategory(null)} />
            {CATEGORIES.map(c => (
              <Chip key={c} icon={<i className={CATEGORY_ICON[c]} />} label={t(`categories.${c}`)} color={category === c ? 'primary' : 'default'} variant={category === c ? 'filled' : 'outlined'} onClick={() => setCategory(c)} />
            ))}
          </Box>

          <Card variant="outlined">
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell sx={{ width: 40 }} />
                  <TableCell sx={{ width: 32 }} />
                  <TableCell>{t('col.check')}</TableCell>
                  <TableCell>{tc('category')}</TableCell>
                  <TableCell>{tc('severity')}</TableCell>
                  <TableCell>{t('col.status')}</TableCell>
                  <TableCell align="right">{t('col.affected')}</TableCell>
                  <TableCell align="right">{tc('points')}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {checks.map(check => {
                  const open = expanded.has(check.id)
                  return (
                    <Fragment key={check.id}>
                      <TableRow hover sx={{ cursor: 'pointer', '& > td': { borderBottom: open ? 'none' : undefined } }} onClick={() => toggle(check.id)}>
                        <TableCell padding="checkbox">
                          <IconButton size="small" aria-label={t(open ? 'collapse' : 'expand')}><i className={open ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} /></IconButton>
                        </TableCell>
                        <TableCell sx={{ color: statusTextColor(check.status) }}>
                          <i className={STATUS_ICON[check.status]} style={{ fontSize: 17 }} />
                        </TableCell>
                        <TableCell>
                          <Typography variant="body2" fontWeight={500}>{t(`checks.${check.id}.name`)}</Typography>
                        </TableCell>
                        <TableCell>
                          <Chip size="small" variant="outlined" icon={<i className={CATEGORY_ICON[check.category]} />} label={t(`categories.${check.category}`)} />
                        </TableCell>
                        <TableCell><Chip size="small" color={SEVERITY_COLOR[check.severity]} label={tc(`severities.${check.severity}`)} /></TableCell>
                        <TableCell>
                          <Chip size="small" color={STATUS_COLOR[check.status]} variant={check.status === 'pass' ? 'filled' : 'outlined'} label={tc(`statuses.${check.status}`)} />
                        </TableCell>
                        <TableCell align="right">
                          {isPerResource(check) ? t('affectedOf', { affected: check.affected, total: check.total }) : check.affected}
                        </TableCell>
                        <TableCell align="right">{`${check.earned}/${check.maxPoints}`}</TableCell>
                      </TableRow>
                      <TableRow>
                        <TableCell colSpan={8} sx={{ p: 0 }}>
                          <Collapse in={open} unmountOnExit>
                            <AuditCheckDetail check={check} refs={view.refs[check.id]} canAccept onAccept={openAcceptance} />
                          </Collapse>
                        </TableCell>
                      </TableRow>
                    </Fragment>
                  )
                })}
              </TableBody>
            </Table>
          </Card>
        </>
      )}

      {clusterId && (
        <RiskAcceptanceDialog
          connectionId=""
          acceptancesUrl={`${API}/${encodeURIComponent(clusterId)}/acceptances`}
          check={acceptance}
          onClose={() => setAcceptance(null)}
          onDone={() => { void load(clusterId, false) }}
        />
      )}
    </Box>
  )
}
