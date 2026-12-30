'use client'
import { useState } from 'react'
import { Box, Button, Chip, IconButton, Table, TableBody, TableCell, TableHead, TablePagination, TableRow, Tooltip, Typography } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { volumeOf, type TrafficEdge, type TrafficEdgeKind, type TrafficMesh, type TrafficNode } from '@/lib/k8s/traffic/model'
import type { IstioWindow } from '@/lib/k8s/traffic/istio'
import { usePaginationLabels } from '../usePaginationLabels'
import { KindIcon } from '../KindIcon'
import { Line } from '../SummaryLine'
import { isProtected, type Selection } from './TrafficGraph'
import { PolicySuggestionDialog } from './PolicySuggestionDialog'
import { RemovePolicyDialog } from './RemovePolicyDialog'
import { EDGE_COLORS, STATUS_LOOK, mtlsState, nodeIcon, portsLabel } from './trafficUi'

export const PANEL_WIDTH = 360
const LABEL_WIDTH = 110
const ROWS = 5

export interface PanelContext {
  nodes: Map<string, TrafficNode>
  edges: TrafficEdge[]
  coverage: boolean
  clusterId: string
  /** May apply a suggested policy or remove one ProxCenter applied (k8s.manage); anyone who sees the traffic may read the suggestion. */
  canManage: boolean
  /** A policy was applied or removed: read the traffic again. */
  onApplied: () => void
  /** Istio's window, when Istio is a source. */
  window?: IstioWindow
  labelOf: (n: TrafficNode | undefined, id: string) => string
  onSelect: (s: Selection | null) => void
}

const MTLS_LOOK = {
  all: { icon: 'ri-lock-line', color: EDGE_COLORS.allowed },
  partial: { icon: 'ri-lock-unlock-line', color: EDGE_COLORS.unprotected },
  none: { icon: 'ri-lock-unlock-line', color: EDGE_COLORS.unprotected },
} as const

/** A padlock for a pair Istio measured: closed when all of it went over mutual TLS, open otherwise. */
export function MtlsMark({ mesh }: { mesh: TrafficMesh }) {
  const t = useTranslations('kubernetes.traffic')
  const state = mtlsState(mesh)
  if (!state) return null
  const total = mesh.requests + mesh.connections
  return (
    <Tooltip title={t(`mtls.${state}`, { pct: Math.round((mesh.mtls / total) * 100) })}>
      <i className={MTLS_LOOK[state].icon} style={{ fontSize: 16, color: MTLS_LOOK[state].color }} aria-label={t(`mtls.${state}`, { pct: Math.round((mesh.mtls / total) * 100) })} />
    </Tooltip>
  )
}

/** What Istio measured on the pair over its window. */
function MeshLines({ mesh, window }: { mesh: TrafficMesh; window?: IstioWindow }) {
  const t = useTranslations('kubernetes.traffic')
  const locale = useLocale()
  const state = mtlsState(mesh)
  const total = mesh.requests + mesh.connections
  const rate = mesh.requests ? Math.round((mesh.errors / mesh.requests) * 1000) / 10 : 0
  return (
    <Section title={t('panel.mesh', { window: window ? t(`window.${window}`) : '' })}>
      {mesh.requests > 0 && (
        <Line icon="ri-exchange-line" label={t('panel.requests')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2">{mesh.requests.toLocaleString(locale)} · {mesh.protocol.toUpperCase()}</Typography>
        </Line>
      )}
      {mesh.requests > 0 && (
        <Line icon="ri-error-warning-line" label={t('panel.errors')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2" sx={{ color: mesh.errors ? EDGE_COLORS.unprotected : undefined }}>{t('panel.errorsValue', { errors: mesh.errors, rate: rate.toLocaleString(locale) })}</Typography>
        </Line>
      )}
      {mesh.p95Ms !== undefined && (
        <Line icon="ri-timer-line" label={t('panel.p95')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2">{mesh.p95Ms.toLocaleString(locale)} ms</Typography>
        </Line>
      )}
      {mesh.connections > 0 && (
        <Line icon="ri-links-line" label={t('panel.connections')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2">{mesh.connections.toLocaleString(locale)}</Typography>
        </Line>
      )}
      {state && (
        <Line icon="ri-lock-line" label={t('panel.mtls')} labelWidth={LABEL_WIDTH}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <MtlsMark mesh={mesh} />
            <Typography variant="body2">{t(`mtls.${state}`, { pct: Math.round((mesh.mtls / total) * 100) })}</Typography>
          </Box>
        </Line>
      )}
    </Section>
  )
}

function StatusChip({ kind }: { kind: TrafficEdgeKind }) {
  const t = useTranslations('kubernetes.traffic')
  const look = STATUS_LOOK[kind]
  return <Chip size="small" variant="outlined" color={look.color} icon={<i className={look.icon} style={{ fontSize: 14 }} />} label={t(`kind.${kind}`)} sx={{ flexShrink: 0 }} />
}

function Name({ node, label, strong = true }: { node?: TrafficNode; label: string; strong?: boolean }) {
  const { icon, iconImg } = nodeIcon(node ?? { kind: 'identity' })
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
      <KindIcon icon={icon} iconImg={iconImg} size={16} />
      <Typography variant="body2" noWrap sx={{ fontWeight: strong ? 600 : 400 }} title={node?.namespace ? `${node.namespace}/${label}` : label}>{label}</Typography>
    </Box>
  )
}

/** A line of pairs, five at a time: the peer, its ports, its flows, a dot of its kind's colour. Click opens the pair. */
function PairList({ pairs, peerOf, withinOf, ctx }: {
  pairs: TrafficEdge[]
  peerOf: (e: TrafficEdge) => string
  /** The other end, when the list is of a namespace: "scanner → cart". */
  withinOf?: (e: TrafficEdge) => string
  ctx: PanelContext
}) {
  const t = useTranslations('kubernetes.traffic')
  const pager = usePaginationLabels()
  const locale = useLocale()
  const [page, setPage] = useState(0)
  if (!pairs.length) return <Typography variant="body2" sx={{ color: 'text.secondary', py: 0.5 }}>{t('panel.none')}</Typography>
  return (
    <>
      <Table size="small" sx={{ tableLayout: 'fixed', '& td': { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', px: 0.75 } }}>
        <TableBody>
          {pairs.slice(page * ROWS, (page + 1) * ROWS).map(e => {
            const peer = peerOf(e)
            return (
              <TableRow key={e.id} hover onClick={() => ctx.onSelect({ type: 'edge', id: e.id })} sx={{ cursor: 'pointer' }}>
                <TableCell sx={{ width: 14 }}>
                  <Tooltip title={t(`kind.${e.kind}`)}><Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: EDGE_COLORS[e.kind] }} /></Tooltip>
                </TableCell>
                <TableCell>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
                    <Name node={ctx.nodes.get(peer)} label={ctx.labelOf(ctx.nodes.get(peer), peer)} strong={false} />
                    {withinOf && (
                      <Typography variant="caption" sx={{ color: 'text.secondary' }} noWrap>
                        {(withinOf(e) === e.target ? '→ ' : '← ') + ctx.labelOf(ctx.nodes.get(withinOf(e)), withinOf(e))}
                      </Typography>
                    )}
                  </Box>
                </TableCell>
                <TableCell sx={{ width: 110 }}><Tooltip title={portsLabel(e, 20)}><span>{portsLabel(e, 2)}</span></Tooltip></TableCell>
                <TableCell align="right" sx={{ width: 56 }}>{volumeOf(e).toLocaleString(locale)}</TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
      {pairs.length > ROWS && (
        <TablePagination {...pager} component="div" count={pairs.length} page={page} onPageChange={(_, p) => setPage(p)} rowsPerPage={ROWS} rowsPerPageOptions={[]} />
      )}
    </>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Typography variant="subtitle2" sx={{ mt: 1 }}>{title}</Typography>
      {children}
    </Box>
  )
}

/** A policy ProxCenter applied to the workload, with its removal for who may manage the cluster. */
function ManagedPolicy({ policy, node, ctx }: { policy: string; node: TrafficNode; ctx: PanelContext }) {
  const t = useTranslations('kubernetes.traffic')
  const [open, setOpen] = useState(false)
  const name = policy.slice(policy.indexOf('/') + 1)
  return (
    <Line icon="ri-file-shield-2-line" label={t('policy.managed')} labelWidth={LABEL_WIDTH}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
        <Typography variant="body2" noWrap title={policy} sx={{ flex: 1, minWidth: 0 }}>{name}</Typography>
        {ctx.canManage && (
          <Tooltip title={t('policy.remove')}>
            <IconButton size="small" aria-label={t('policy.removeOne', { name })} onClick={() => setOpen(true)} sx={{ my: -0.5 }}>
              <i className="ri-delete-bin-line" style={{ fontSize: 16 }} />
            </IconButton>
          </Tooltip>
        )}
      </Box>
      {open && <RemovePolicyDialog clusterId={ctx.clusterId} policy={policy} workload={node.name} onClose={() => setOpen(false)} onRemoved={ctx.onApplied} />}
    </Line>
  )
}

/** How a workload is isolated: per direction, the policies, or "not protected"; then those ProxCenter applied. */
function Protection({ node, ctx }: { node: TrafficNode; ctx: PanelContext }) {
  const t = useTranslations('kubernetes.traffic')
  if (!node.isolation) return null
  const line = (dir: 'ingress' | 'egress', icon: string) => {
    const names = node.isolation![dir]
    return (
      <Line icon={icon} label={t(`panel.${dir}`)} labelWidth={LABEL_WIDTH}>
        {names.length
          ? <Typography variant="body2" noWrap title={names.join(', ')} sx={{ color: EDGE_COLORS.allowed }}>{names.join(', ')}</Typography>
          : <Typography variant="body2" sx={{ color: EDGE_COLORS.unprotected }}>{t(`panel.open.${dir}`)}</Typography>}
      </Line>
    )
  }
  return (
    <>
      {line('ingress', 'ri-login-box-line')}
      {line('egress', 'ri-logout-box-r-line')}
      {(node.isolation.managed ?? []).map(p => <ManagedPolicy key={p} policy={p} node={node} ctx={ctx} />)}
    </>
  )
}

function PairDetail({ edge, ctx }: { edge: TrafficEdge; ctx: PanelContext }) {
  const t = useTranslations('kubernetes.traffic')
  const locale = useLocale()
  const src = ctx.nodes.get(edge.source)
  const dst = ctx.nodes.get(edge.target)
  const fmt = (n: number) => n.toLocaleString(locale)
  const rule = [...(dst?.isolation?.ingress ?? []), ...(src?.isolation?.egress ?? [])]
  return (
    <>
      <Line icon="ri-logout-box-r-line" label={t('col.source')} labelWidth={LABEL_WIDTH}><Name node={src} label={ctx.labelOf(src, edge.source)} /></Line>
      <Line icon="ri-login-box-line" label={t('col.destination')} labelWidth={LABEL_WIDTH}><Name node={dst} label={ctx.labelOf(dst, edge.target)} /></Line>
      {edge.flows > 0 && (
        <>
          <Line icon="ri-pulse-line" label={t('col.flows')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{fmt(edge.flows)}</Typography></Line>
          <Line icon="ri-forbid-line" label={t('col.dropped')} labelWidth={LABEL_WIDTH}>
            <Typography variant="body2" sx={{ color: edge.dropped ? EDGE_COLORS.blocked : undefined }}>{fmt(edge.dropped)}</Typography>
          </Line>
          <Line icon="ri-time-line" label={t('col.lastSeen')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{new Date(edge.lastSeen).toLocaleString(locale)}</Typography></Line>
        </>
      )}
      {ctx.coverage && edge.kind !== 'blocked' && (
        <Line icon="ri-shield-check-line" label={t('panel.rule')} labelWidth={LABEL_WIDTH}>
          {rule.length
            ? <Typography variant="body2" noWrap title={rule.join(', ')}>{rule.join(', ')}</Typography>
            : <Typography variant="body2" sx={{ color: EDGE_COLORS.unprotected }}>{t('panel.noRule')}</Typography>}
        </Line>
      )}
      {edge.deniedBy.length > 0 && (
        <Line icon="ri-shield-cross-line" label={t('panel.deniedBy')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2" noWrap title={edge.deniedBy.join(', ')}>{edge.deniedBy.join(', ')}</Typography>
        </Line>
      )}
      {edge.remotes.length > 0 && (
        <Line icon="ri-earth-line" label={t('panel.remotes')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2" noWrap title={edge.remotes.join(', ')}>{edge.remotes.join(', ')}</Typography>
        </Line>
      )}
      {edge.services.length > 0 && (
        <Line icon="ri-router-line" label={t('panel.services')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2" noWrap title={edge.services.join(', ')}>{edge.services.join(', ')}</Typography>
        </Line>
      )}
      {edge.http && (
        <Line icon="ri-global-line" label="HTTP" labelWidth={LABEL_WIDTH}>
          <Typography variant="body2">{t('panel.httpValue', { requests: edge.http.requests, errors: edge.http.errors })}</Typography>
        </Line>
      )}
      {edge.mesh && <MeshLines mesh={edge.mesh} window={ctx.window} />}
      {edge.ports.length > 0 && (
      <Section title={t('panel.ports')}>
        <Table size="small" sx={{ tableLayout: 'fixed', '& td, & th': { whiteSpace: 'nowrap', px: 0.75 } }}>
          <TableHead>
            <TableRow>
              <TableCell>{t('panel.port')}</TableCell>
              <TableCell align="right" sx={{ width: 80 }}>{t('col.flows')}</TableCell>
              <TableCell align="right" sx={{ width: 80 }}>{t('col.dropped')}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {edge.ports.map(p => (
              <TableRow key={`${p.protocol}/${p.port ?? ''}`}>
                <TableCell>{p.port ? `${p.protocol}/${p.port}` : p.protocol || '?'}</TableCell>
                <TableCell align="right">{fmt(p.flows)}</TableCell>
                <TableCell align="right" sx={{ color: p.dropped ? EDGE_COLORS.blocked : undefined }}>{fmt(p.dropped)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>
      )}
      {edge.dropReasons.length > 0 && (
        <Section title={t('panel.dropReasons')}>
          {edge.dropReasons.map(r => (
            <Box key={r.reason} sx={{ display: 'flex', justifyContent: 'space-between', px: 0.75 }}>
              <Typography variant="body2">{r.reason}</Typography>
              <Typography variant="body2" sx={{ color: EDGE_COLORS.blocked }}>{fmt(r.count)}</Typography>
            </Box>
          ))}
        </Section>
      )}
    </>
  )
}

/** A policy is suggested for a workload that receives traffic, not for the cluster's own plumbing. */
function suggestable(node: TrafficNode, ctx: PanelContext): boolean {
  return node.kind === 'workload' && !!node.namespace && !node.system && ctx.edges.some(e => e.target === node.id)
}

/** The first action of a workload's panel: suggest its ingress policy, labelled so it is found. */
function SuggestAction({ node, ctx }: { node: TrafficNode; ctx: PanelContext }) {
  const t = useTranslations('kubernetes.traffic')
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="small" variant="outlined" color="inherit" fullWidth startIcon={<i className="ri-shield-check-line" />} onClick={() => setOpen(true)} sx={{ my: 0.75, justifyContent: 'flex-start' }}>
        {t('policy.suggest')}
      </Button>
      {open && (
        <PolicySuggestionDialog
          clusterId={ctx.clusterId}
          namespace={node.namespace!}
          workload={node.name}
          canManage={ctx.canManage}
          nodes={ctx.nodes}
          labelOf={ctx.labelOf}
          onClose={() => setOpen(false)}
          onApplied={ctx.onApplied}
        />
      )}
    </>
  )
}

function NodeDetail({ node, ctx }: { node: TrafficNode; ctx: PanelContext }) {
  const t = useTranslations('kubernetes.traffic')
  const incoming = ctx.edges.filter(e => e.target === node.id)
  const outgoing = ctx.edges.filter(e => e.source === node.id)
  return (
    <>
      {node.namespace && <Line icon="ri-stack-line" label={t('panel.namespace')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{node.namespace}</Typography></Line>}
      <Protection node={node} ctx={ctx} />
      <Section title={t('panel.receivesFrom', { count: incoming.length })}><PairList pairs={incoming} peerOf={e => e.source} ctx={ctx} /></Section>
      <Section title={t('panel.sendsTo', { count: outgoing.length })}><PairList pairs={outgoing} peerOf={e => e.target} ctx={ctx} /></Section>
    </>
  )
}

function NamespaceDetail({ namespace, ctx }: { namespace: string; ctx: PanelContext }) {
  const t = useTranslations('kubernetes.traffic')
  const inside = (id: string) => ctx.nodes.get(id)?.namespace === namespace
  const members = [...ctx.nodes.values()].filter(n => n.namespace === namespace)
  const incoming = ctx.edges.filter(e => inside(e.target) && !inside(e.source))
  const outgoing = ctx.edges.filter(e => inside(e.source) && !inside(e.target))
  const internal = ctx.edges.filter(e => inside(e.source) && inside(e.target))
  return (
    <>
      <Line icon="ri-apps-2-line" label={t('panel.workloads')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{members.length}</Typography></Line>
      {ctx.coverage && (
        <Line icon="ri-shield-check-line" label={t('panel.protected')} labelWidth={LABEL_WIDTH}>
          <Typography variant="body2">{members.filter(isProtected).length}/{members.length}</Typography>
        </Line>
      )}
      <Section title={t('panel.receivesFrom', { count: incoming.length })}><PairList pairs={incoming} peerOf={e => e.source} withinOf={e => e.target} ctx={ctx} /></Section>
      <Section title={t('panel.sendsTo', { count: outgoing.length })}><PairList pairs={outgoing} peerOf={e => e.target} withinOf={e => e.source} ctx={ctx} /></Section>
      <Section title={t('panel.internal', { count: internal.length })}><PairList pairs={internal} peerOf={e => e.source} withinOf={e => e.target} ctx={ctx} /></Section>
    </>
  )
}

/** The side panel of the selection: a pair (or the pairs a folded namespace merges), a workload, a namespace. */
export function TrafficPanel({ selection, mergedPairs, ctx }: { selection: Selection; mergedPairs?: TrafficEdge[]; ctx: PanelContext }) {
  const t = useTranslations('kubernetes.traffic')
  let title: React.ReactNode
  let chip: React.ReactNode = null
  let body: React.ReactNode
  if (selection.type === 'edge') {
    const pair = ctx.edges.find(e => e.id === selection.id)
    if (pair) {
      title = t('panel.pairTitle')
      chip = <StatusChip kind={pair.kind} />
      body = <PairDetail edge={pair} ctx={ctx} />
    } else {
      title = t('panel.pairsTitle', { count: mergedPairs?.length ?? 0 })
      body = <PairList pairs={mergedPairs ?? []} peerOf={e => e.target} ctx={ctx} />
    }
  } else if (selection.type === 'node') {
    const node = ctx.nodes.get(selection.id)
    title = node ? <Name node={node} label={ctx.labelOf(node, selection.id)} /> : selection.id
    body = node ? (
      <>
        {suggestable(node, ctx) && <SuggestAction node={node} ctx={ctx} />}
        <NodeDetail node={node} ctx={ctx} />
      </>
    ) : null
  } else {
    title = <Name node={{ kind: 'workload', workloadKind: 'Namespace' } as TrafficNode} label={selection.namespace} />
    body = <NamespaceDetail namespace={selection.namespace} ctx={ctx} />
  }
  return (
    <Box sx={{ width: PANEL_WIDTH, flexShrink: 0, borderLeft: '1px solid', borderColor: 'divider', pl: 1.5, display: 'flex', flexDirection: 'column', gap: 0.25, overflowY: 'auto', minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minHeight: 36 }}>
        <Box sx={{ minWidth: 0, flex: 1, fontWeight: 600 }}>{typeof title === 'string' ? <Typography variant="subtitle1" noWrap sx={{ fontWeight: 600 }}>{title}</Typography> : title}</Box>
        {chip}
        <IconButton size="small" onClick={() => ctx.onSelect(null)} aria-label={t('panel.close')}><i className="ri-close-line" /></IconButton>
      </Box>
      {body}
    </Box>
  )
}
