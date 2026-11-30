'use client'
import { Box, Chip, Drawer, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import type { TrafficEdge, TrafficNode } from '@/lib/k8s/traffic/model'
import { KindIcon } from '../KindIcon'
import { Line } from '../SummaryLine'
import { nodeIcon } from './trafficUi'

const LABEL_WIDTH = 170

function Endpoint({ node, label }: { node?: TrafficNode; label: string }) {
  const { icon, iconImg } = nodeIcon(node ?? { kind: 'identity' })
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
      <KindIcon icon={icon} iconImg={iconImg} size={18} />
      <Typography variant="body2" noWrap sx={{ fontWeight: 600 }} title={label}>{label}</Typography>
      {node?.namespace && <Chip size="small" icon={<i className="ri-stack-line" />} label={node.namespace} />}
    </Box>
  )
}

/** One pair: its counts, ports, why traffic was dropped and by which policies. */
export function TrafficEdgeDrawer({ edge, nodes, labelOf, onClose }: {
  edge: TrafficEdge | null
  nodes: Map<string, TrafficNode>
  labelOf: (n: TrafficNode | undefined, id: string) => string
  onClose: () => void
}) {
  const t = useTranslations('kubernetes.traffic')
  const locale = useLocale()
  const src = edge ? nodes.get(edge.source) : undefined
  const dst = edge ? nodes.get(edge.target) : undefined
  const fmt = (n: number) => n.toLocaleString(locale)
  return (
    <Drawer
      anchor="right"
      open={!!edge}
      onClose={onClose}
      slotProps={{ paper: { sx: { width: 640, maxWidth: '100vw', p: 2, height: 'calc(100% - var(--taskbar-height, 0px))' } } }}
    >
      {edge && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className="ri-route-line" style={{ fontSize: 20 }} />
            <Typography variant="h6" sx={{ fontSize: '1.05rem', fontWeight: 600 }}>{t('drawer.title')}</Typography>
            <Box sx={{ flex: 1 }} />
            {edge.dropped > 0 && <Chip size="small" color="error" variant="outlined" label={t('droppedCount', { count: edge.dropped })} />}
            <IconButton size="small" onClick={onClose} aria-label={t('drawer.close')}><i className="ri-close-line" /></IconButton>
          </Box>

          <Box sx={{ display: 'flex', flexDirection: 'column' }}>
            <Line icon="ri-logout-box-r-line" label={t('col.source')} labelWidth={LABEL_WIDTH}><Endpoint node={src} label={labelOf(src, edge.source)} /></Line>
            <Line icon="ri-login-box-line" label={t('col.destination')} labelWidth={LABEL_WIDTH}><Endpoint node={dst} label={labelOf(dst, edge.target)} /></Line>
            <Line icon="ri-pulse-line" label={t('col.flows')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{fmt(edge.flows)}</Typography></Line>
            <Line icon="ri-forbid-line" label={t('col.dropped')} labelWidth={LABEL_WIDTH}>
              <Typography variant="body2" color={edge.dropped ? 'error.main' : undefined}>{fmt(edge.dropped)}</Typography>
            </Line>
            <Line icon="ri-time-line" label={t('col.lastSeen')} labelWidth={LABEL_WIDTH}>
              <Typography variant="body2">{new Date(edge.lastSeen).toLocaleString(locale)}</Typography>
            </Line>
            {edge.services.length > 0 && (
              <Line icon="ri-router-line" label={t('drawer.services')} labelWidth={LABEL_WIDTH}>
                <Typography variant="body2" noWrap title={edge.services.join(', ')}>{edge.services.join(', ')}</Typography>
              </Line>
            )}
            {edge.remotes.length > 0 && (
              <Line icon="ri-earth-line" label={t('drawer.remotes')} labelWidth={LABEL_WIDTH}>
                <Typography variant="body2" noWrap title={edge.remotes.join(', ')}>{edge.remotes.join(', ')}</Typography>
              </Line>
            )}
            {edge.http && (
              <Line icon="ri-global-line" label={t('drawer.http')} labelWidth={LABEL_WIDTH}>
                <Typography variant="body2">{t('drawer.httpValue', { requests: edge.http.requests, errors: edge.http.errors })}</Typography>
              </Line>
            )}
            {edge.deniedBy.length > 0 && (
              <Line icon="ri-shield-cross-line" label={t('drawer.deniedBy')} labelWidth={LABEL_WIDTH}>
                <Typography variant="body2" noWrap title={edge.deniedBy.join(', ')}>{edge.deniedBy.join(', ')}</Typography>
              </Line>
            )}
          </Box>

          <Typography variant="subtitle2">{t('drawer.ports')}</Typography>
          <Table size="small" sx={{ tableLayout: 'fixed', '& td, & th': { whiteSpace: 'nowrap' } }}>
            <TableHead>
              <TableRow>
                <TableCell>{t('drawer.port')}</TableCell>
                <TableCell align="right" sx={{ width: 120 }}>{t('col.flows')}</TableCell>
                <TableCell align="right" sx={{ width: 120 }}>{t('col.dropped')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {edge.ports.map(p => (
                <TableRow key={`${p.protocol}/${p.port ?? ''}`}>
                  <TableCell>{p.port ? `${p.protocol}/${p.port}` : p.protocol || '?'}</TableCell>
                  <TableCell align="right">{fmt(p.flows)}</TableCell>
                  <TableCell align="right" sx={{ color: p.dropped ? 'error.main' : undefined }}>{fmt(p.dropped)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          {edge.dropReasons.length > 0 && (
            <>
              <Typography variant="subtitle2">{t('drawer.dropReasons')}</Typography>
              <Table size="small" sx={{ tableLayout: 'fixed', '& td, & th': { whiteSpace: 'nowrap' } }}>
                <TableBody>
                  {edge.dropReasons.map(r => (
                    <TableRow key={r.reason}>
                      <TableCell>{r.reason}</TableCell>
                      <TableCell align="right" sx={{ width: 120, color: 'error.main' }}>{fmt(r.count)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )}
        </Box>
      )}
    </Drawer>
  )
}
