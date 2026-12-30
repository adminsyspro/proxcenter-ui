'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Button, Checkbox, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { stringify } from 'yaml'
import type { PolicySuggestion } from '@/lib/k8s/traffic/suggest'
import type { TrafficNode } from '@/lib/k8s/traffic/model'
import { KindIcon } from '../KindIcon'
import { Line } from '../SummaryLine'
import { nodeIcon } from './trafficUi'
import K8sLoading from '@/components/k8s/K8sLoading'

const LABEL_WIDTH = 150
/** Both lists on one grid: the control, the source, its ports (or why it is left out). */
const ROW_GRID = '40px minmax(0, 1fr) minmax(0, 1.25fr)'

function SectionTitle({ icon, title }: { icon: string; title: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 1.5 }}>
      <i className={icon} style={{ fontSize: 16, opacity: 0.75 }} />
      <Typography variant="subtitle2">{title}</Typography>
    </Box>
  )
}

function RowList({ children }: { children: React.ReactNode }) {
  return <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, '& > div + div': { borderTop: '1px solid', borderColor: 'divider' } }}>{children}</Box>
}

/** One source on one line, aligned with the lines of the other list. */
function Row({ lead, icon, name, caption, detail, dimmed = false, struck = false, muted = false }: {
  lead: React.ReactNode
  icon: React.ReactNode
  name: string
  caption?: string
  detail: string
  dimmed?: boolean
  struck?: boolean
  muted?: boolean
}) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: ROW_GRID, alignItems: 'center', columnGap: 1, minHeight: 40, pr: 1.5, opacity: dimmed ? 0.55 : 1 }}>
      <Box sx={{ display: 'flex', justifyContent: 'center' }}>{lead}</Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        {icon}
        <Typography variant="body2" noWrap title={name} sx={{ fontWeight: muted ? 400 : 600, textDecoration: struck ? 'line-through' : undefined }}>{name}</Typography>
        {caption && <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap>{caption}</Typography>}
      </Box>
      <Typography variant="body2" sx={{ color: muted ? 'text.secondary' : undefined }} noWrap title={detail}>{detail}</Typography>
    </Box>
  )
}

/** The graph's node, or one rebuilt from its id when the current view no longer holds it (an identity, the world). */
function nodeOf(nodes: Map<string, TrafficNode>, id: string, name: string): TrafficNode | undefined {
  const known = nodes.get(id)
  if (known) return known
  if (id === 'world') return { id, kind: 'world', name, system: false }
  if (id.startsWith('i:')) return { id, kind: 'identity', name, identity: name, system: true }
  return undefined
}

type Loaded = { state: 'loading' } | { state: 'error'; code: string } | { state: 'ready'; suggestion: PolicySuggestion }
type Applied = { state: 'idle' } | { state: 'busy' } | { state: 'done'; name: string; replaced: boolean } | { state: 'error'; code: string }

function errorKey(code: string): string {
  return ['not_found', 'no_selector', 'system_workload', 'foreign_policy', 'forbidden'].includes(code) ? code : 'unreachable'
}

/** The ingress policy ProxCenter suggests for a workload: what it allows, what it cannot name, the YAML; applied on demand. */
export function PolicySuggestionDialog({ clusterId, namespace, workload, canManage, nodes, labelOf, onClose, onApplied }: {
  clusterId: string
  namespace: string
  workload: string
  canManage: boolean
  nodes: Map<string, TrafficNode>
  /** The view's name of a node (identities and the outside world translated). */
  labelOf: (n: TrafficNode | undefined, id: string) => string
  onClose: () => void
  onApplied: () => void
}) {
  const t = useTranslations('kubernetes.traffic.policy')
  const locale = useLocale()
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  const [applied, setApplied] = useState<Applied>({ state: 'idle' })
  const [checked, setChecked] = useState(false)
  const [showYaml, setShowYaml] = useState(false)
  // Sources seen but left out: the suggestion is computed again without them.
  const [exclude, setExclude] = useState<string[]>([])
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/traffic/policy`

  useEffect(() => {
    const ac = new AbortController()
    const q = new URLSearchParams({ namespace, workload })
    for (const id of exclude) q.append('exclude', id)
    fetch(`${base}?${q}`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        setLoaded(res.ok && body ? { state: 'ready', suggestion: body } : { state: 'error', code: body?.error ?? 'unreachable' })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ state: 'error', code: 'unreachable' }) })
    return () => ac.abort()
  }, [base, namespace, workload, exclude])

  const s = loaded.state === 'ready' ? loaded.suggestion : null
  const yaml = useMemo(() => (s ? stringify(s.policy) : ''), [s])
  const time = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString(locale) : '')
  const basis = s ? [s.since ? t('basisHubble', { since: time(s.since), until: time(s.until) }) : null, s.window ? t('basisIstio', { window: s.window }) : null].filter(Boolean).join(' · ') : ''

  const apply = async () => {
    setApplied({ state: 'busy' })
    const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ namespace, workload, exclude }) }).catch(() => null)
    const body = res ? await res.json().catch(() => null) : null
    if (!res?.ok) { setApplied({ state: 'error', code: body?.error ?? 'unreachable' }); return }
    // The demo turns every write down with a 200 and its own warning: nothing was applied.
    if (body?.demo === true) { setApplied({ state: 'idle' }); return }
    setApplied({ state: 'done', name: body?.name ?? '', replaced: body?.replaced === true })
    onApplied()
  }

  const busy = applied.state === 'busy'
  const portsText = (ports: string[], kept: boolean) => {
    if (!kept) return t('refused')
    return ports.length ? ports.join(', ') : t('allPorts')
  }
  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className="ri-shield-check-line" />
        {t('title', { workload })}
      </DialogTitle>
      <DialogContent dividers sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {loaded.state === 'loading' && <K8sLoading />}
        {loaded.state === 'error' && <Alert severity="error">{t(`error.${errorKey(loaded.code)}`)}</Alert>}
        {s && (
          <>
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('intro')}</Typography>
            <Box>
              <Line icon="ri-stack-line" label={t('namespace')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{s.namespace}</Typography></Line>
              <Line icon="ri-file-shield-2-line" label={t('name')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{s.name}</Typography></Line>
              <Line icon="ri-time-line" label={t('basis')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{basis}</Typography></Line>
            </Box>

            <SectionTitle icon="ri-checkbox-circle-line" title={t('allowed', { count: s.allowed.length })} />
            {s.allowed.length === 0 && <Alert severity="warning">{t('denyAll')}</Alert>}
            {s.allowed.length + s.excluded.length > 0 && (
              <RowList>
                {[...s.allowed, ...s.excluded].map(a => {
                  const { icon, iconImg } = nodeIcon(nodes.get(a.id) ?? { kind: a.namespace ? 'workload' : 'world' })
                  const kept = !exclude.includes(a.id)
                  const label = a.namespace ? a.name : labelOf(nodes.get(a.id), t('outside'))
                  return (
                    <Row
                      key={a.id}
                      dimmed={!kept}
                      lead={(
                        <Checkbox
                          size="small"
                          checked={kept}
                          disabled={applied.state === 'done' || busy}
                          onChange={() => setExclude(prev => (kept ? [...prev, a.id] : prev.filter(x => x !== a.id)))}
                          slotProps={{ input: { 'aria-label': t('keep', { name: label }) } }}
                        />
                      )}
                      icon={<KindIcon icon={icon} iconImg={iconImg} size={16} />}
                      name={label}
                      struck={!kept}
                      caption={a.namespace}
                      detail={portsText(a.ports, kept)}
                    />
                  )
                })}
              </RowList>
            )}

            {s.skipped.length > 0 && (
              <>
                <SectionTitle icon="ri-information-line" title={t('skipped', { count: s.skipped.length })} />
                <RowList>
                  {s.skipped.map(k => {
                    const n = nodeOf(nodes, k.id, k.name)
                    const { icon, iconImg } = nodeIcon(n ?? { kind: 'identity' })
                    return (
                      <Row
                        key={k.id}
                        lead={<i className="ri-subtract-line" style={{ fontSize: 16, opacity: 0.5 }} />}
                        icon={<KindIcon icon={icon} iconImg={iconImg} size={16} />}
                        name={labelOf(n, k.name)}
                        detail={t(`reason.${k.reason}`)}
                        muted
                      />
                    )
                  })}
                </RowList>
              </>
            )}

            <Alert severity="warning" sx={{ mt: 1.5 }}>{t('warning', { workload })}</Alert>

            <Box sx={{ mt: 1, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', px: 1, minHeight: 40 }}>
                <Button size="small" color="inherit" onClick={() => setShowYaml(v => !v)} startIcon={<i className={showYaml ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />}>{t('yaml')}</Button>
                <Box sx={{ flex: 1 }} />
                <Button size="small" onClick={() => void navigator.clipboard?.writeText(yaml)} startIcon={<i className="ri-file-copy-line" />}>{t('copy')}</Button>
              </Box>
              <Collapse in={showYaml}>
                <Box component="pre" sx={{ m: 0, px: 1.5, py: 1, maxHeight: 280, overflow: 'auto', bgcolor: 'action.hover', fontSize: 12, fontFamily: 'monospace', borderTop: '1px solid', borderColor: 'divider' }}>{yaml}</Box>
              </Collapse>
            </Box>

            {applied.state === 'done' && <Alert severity="success">{t(applied.replaced ? 'replaced' : 'created', { name: applied.name })}</Alert>}
            {applied.state === 'error' && <Alert severity="error">{t(`error.${errorKey(applied.code)}`)}</Alert>}
          </>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3 }}>
        {canManage && s && applied.state !== 'done' && (
          <FormControlLabel
            sx={{ mr: 'auto' }}
            control={<Checkbox size="small" checked={checked} disabled={busy} onChange={e => setChecked(e.target.checked)} />}
            label={<Typography variant="body2">{t('confirm')}</Typography>}
          />
        )}
        <Button onClick={onClose} disabled={busy}>{t('close')}</Button>
        {canManage && s && applied.state !== 'done' && (
          <Button variant="contained" disabled={!checked || busy} onClick={() => void apply()}>{t('apply')}</Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
