'use client'

import { useMemo, type CSSProperties, type ReactNode } from 'react'

import { Box, CircularProgress, Tooltip, Typography } from '@mui/material'
import type { Theme } from '@mui/material/styles'
import { useFormatter, useTranslations } from 'next-intl'

import { hostSummary, type HostGroup, type OsdIssue, type Ratios } from '@/lib/ceph/hostMap'
import { flagsOnOsd, hostFlagsForNode, type ScopedFlagMap } from '@/lib/ceph/osdFlagsView'
import { lanesOf, serverFrames, serverLinks, type Lane, type ServerFrame, type ServerLinks } from '@/lib/ceph/serverMap'
import type { CephNetworks, ClusterNet, NetUse } from '@/lib/ceph/serverNetworks'
import type { SiteLayout } from '@/lib/ceph/siteTolerance'
import type { CephInventory } from '@/lib/ceph/types'

import { useDomainLabel } from './CrushRules'
import { useCephNetworks } from './hooks/useCephNetworks'
import { HostTags, Tag } from './HostTags'
import Chassis, { chassisVars, EAR, OsdDrive, Socket } from './ServerChassis'
import { HostGlyph, TABULAR, usePercent } from './ui'

/*
   The servers of the cluster and the networks they share. One line per network at the top, one frame per
   site, one card per server with a port on each network it is on. Drawn in CSS alone: the positions
   follow the width without measuring anything.
*/

const GAP = 14
/** Between two servers of a column. */
const ROW_GAP = 12
const LANE = 13
const LANE_START = 16
const BUS_TOP = 14
const BUS = 26
const FRAME_HEAD = 40
const CARD_MIN = 108
const PORT_TOP = 30
const PORT_STEP = 22
const COLUMN_MIN = 280
/** Above this many OSDs on one server, narrow drives without their number. */
const LABELLED_OSDS = 8

/** One shade per network, from black to orange; from white in the dark theme, where black would not show. */
const HUES = [['#1E1E1E', '#F1F1F4'], ['#A84300', '#FDBA74'], ['#F28C28', '#F0801A'], ['#F9C48A', '#A8500F']]
const hue = (n: number) => `var(--net-${Math.min(n, HUES.length - 1)})`
const hueVars = (theme: Theme) => ({
  ...Object.fromEntries(HUES.map(([light], n) => [`--net-${n}`, light])),
  ...theme.applyStyles('dark', Object.fromEntries(HUES.map(([, dark], n) => [`--net-${n}`, dark]))),
})

const laneX = (n: number) => LANE_START + n * LANE
const lanesWidth = (nets: number) => (nets > 0 ? laneX(nets) + 14 : 12)
const busY = (n: number) => BUS_TOP + n * BUS
const portY = (n: number, nets: number) => (nets === 1 ? CARD_MIN / 2 : PORT_TOP + n * PORT_STEP)

type Translate = ReturnType<typeof useTranslations<'cephCockpit'>>

const wire = (color: string, live: boolean, vertical: boolean): CSSProperties =>
  ({ position: 'absolute', zIndex: 1, [vertical ? 'borderLeft' : 'borderTop']: `2px ${live ? 'solid' : 'dashed'} ${color}` })

const cutColor = 'var(--net-cut)'
const deadColor = 'var(--net-dead)'

function useNetLabel(nets: ClusterNet[]) {
  const t = useTranslations('cephCockpit')
  const format = useFormatter()
  const links = nets.flatMap(n => n.uses).filter(u => u.startsWith('corosync')).length

  const use = (u: NetUse) => {
    if (u === 'public' || u === 'cluster') return t(`overview.servers.${u}`)

    return links > 1 ? t('overview.servers.corosyncLink', { n: Number(u.slice('corosync'.length)) }) : t('overview.servers.corosync')
  }

  return (net: ClusterNet) => format.list(net.uses.map(use), { type: 'conjunction' })
}

/** What the server is on: its addresses and the interfaces that hold them. */
function Addresses({ name, links, nets, t }: Readonly<{ name: string; links: ServerLinks; nets: ClusterNet[]; t: Translate }>) {
  const label = useNetLabel(nets)

  return (
    <Box data-testid='server-addresses' sx={{ px: 0.5, py: 0.25 }}>
      <Typography component='div' sx={{ fontSize: 13, fontWeight: 700, mb: 0.5 }}>{name}</Typography>
      {links.addresses === null ? (
        <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t(links.off ? 'overview.servers.off' : 'overview.servers.addressesUnread')}</Typography>
      ) : (
        <Box component='table' sx={{ borderCollapse: 'collapse', fontSize: 12, '& td': { py: 0.25, pr: 1.75, ...TABULAR }, '& td:last-child': { pr: 0, color: 'text.secondary' } }}>
          <tbody>
            {links.addresses.map(a => {
              const n = nets.findIndex(net => net.id === a.net)

              return (
                <tr key={`${a.net}-${a.address}`}>
                  <td>
                    <Box component='span' style={{ backgroundColor: n < 0 ? deadColor : hue(n) }} sx={{ display: 'inline-block', width: 8, height: 8, borderRadius: '2px', mr: 0.875 }} />
                    <Box component='span' sx={{ display: 'inline-block', '&::first-letter': { textTransform: 'uppercase' } }}>{n < 0 ? t('overview.servers.other') : label(nets[n])}</Box>
                  </td>
                  <td>{a.address}</td>
                  <td>{a.iface}</td>
                </tr>
              )
            })}
          </tbody>
        </Box>
      )}
    </Box>
  )
}

export interface ServerMapProps {
  conn: string
  inventory: CephInventory
  layout: SiteLayout | null
  ratios: Ratios
  hostFlags: ScopedFlagMap
  osdFlags: ScopedFlagMap
  issues: Map<number, OsdIssue[]>
  onOpenOsd: (id: number) => void
}

interface ServerProps extends Omit<ServerMapProps, 'conn'> {
  host: HostGroup
  links: ServerLinks
  nets: ClusterNet[]
  lanes: Lane[]
  row: number
}

/** The state of the OSDs of a server in a line. */
function OsdLine({ host, ratios }: Readonly<{ host: HostGroup; ratios: Ratios }>) {
  const t = useTranslations('cephCockpit')
  const percent = usePercent()
  const { down, avg } = hostSummary(host.osds, ratios)

  if (host.osds.length === 0) return <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('overview.servers.noOsd')}</Typography>
  if (down > 0) return <Typography variant='caption' sx={{ color: 'error.main', fontWeight: 600 }}>{t('overview.servers.osdsDown', { down, total: host.osds.length })}</Typography>

  return <Typography variant='caption' sx={{ color: 'text.secondary', ...TABULAR }}>{t('overview.servers.osds', { count: host.osds.length, pct: percent(avg) })}</Typography>
}

function Server({ host, links, nets, lanes, row, inventory, layout, ratios, hostFlags, osdFlags, issues, onOpenOsd }: Readonly<ServerProps>) {
  const t = useTranslations('cephCockpit')
  const left = lanesWidth(nets.length)
  const minHeight = Math.max(CARD_MIN, portY(nets.length - 1, nets.length) + 24)
  const small = host.osds.length > LABELLED_OSDS
  const tiebreaker = layout?.tiebreaker != null && inventory.monitors.list.some(m => m.name === layout.tiebreaker && m.host === host.name)

  return (
    <Box data-testid='server-row' data-server={host.name} sx={{ position: 'relative', mb: `${ROW_GAP}px`, pl: `${left}px`, pr: 1.5, '&:has(.server-links:hover) .server-card': { borderColor: 'primary.main' } }}>
      {nets.map((net, n) => {
        const { last, live } = lanes[n]
        const state = links.ports[n]
        const y = portY(n, nets.length)
        const color = state === 'on' ? hue(n) : cutColor

        return (
          <Box key={net.id} aria-hidden>
            {row <= last && <span style={{ ...wire(live ? hue(n) : deadColor, live, true), left: laneX(n) - 1, top: -ROW_GAP, ...(row === last ? { height: ROW_GAP + y } : { bottom: 0 }) }} />}
            {state !== 'none' && (
              <>
                <span data-testid='server-port' data-net={net.id} data-state={state} style={{ ...wire(color, state === 'on', false), left: laneX(n), top: y - 1, width: left + 6 - laneX(n) }} />
                {state === 'on' && <span style={{ position: 'absolute', zIndex: 2, left: laneX(n) - 3, top: y - 3, width: 6, height: 6, borderRadius: '50%', backgroundColor: color }} />}
                <Socket left={left} y={y} color={color} on={state === 'on'} />
              </>
            )}
          </Box>
        )
      })}
      {nets.length > 0 && (
        <Tooltip
          title={<Addresses name={host.name} links={links} nets={nets} t={t} />}
          placement='bottom-start'
          disableInteractive
          enterDelay={150}
          slotProps={{ tooltip: { sx: theme => ({ maxWidth: 'none', bgcolor: 'background.paper', color: 'text.primary', border: '1px solid', borderColor: 'divider', boxShadow: 4, ...hueVars(theme), '--net-dead': 'currentColor' }) } }}
        >
          {/* Its cables and sockets: a wider target than their two pixels. */}
          <Box className='server-links' data-testid='server-links' sx={{ position: 'absolute', zIndex: 4, top: 0, bottom: 0 }} style={{ left: laneX(0) - 6, width: left + EAR + 6 - laneX(0) }} />
        </Tooltip>
      )}
      <Chassis
        off={links.off}
        minHeight={minHeight}
        head={(
          <>
            <HostGlyph host={host.name} inventory={inventory} />
            <Typography component='span' noWrap title={host.name} sx={{ fontSize: 13, fontWeight: 700, minWidth: 0, color: links.off ? 'text.secondary' : 'text.primary' }}>{host.name}</Typography>
            {links.off && <Typography component='span' sx={{ fontSize: 11.5, fontWeight: 600, color: 'error.main', flex: 'none' }}>{t('overview.servers.off')}</Typography>}
            <Box sx={{ display: 'flex', gap: 0.5, minWidth: 0, overflow: 'hidden' }}>
              {!links.off && <HostTags host={host} flags={hostFlagsForNode(hostFlags, host.name).flags} t={t} />}
              {tiebreaker && <Tag>{t('overview.sites.tiebreaker')}</Tag>}
            </Box>
          </>
        )}
        drives={host.osds.length > 0 && host.osds.map(o => (
          <OsdDrive
            key={o.id}
            osd={o}
            ratios={ratios}
            flags={flagsOnOsd(o.id, host.name, osdFlags, hostFlags).map(f => f.flag)}
            issues={issues.get(o.id) ?? []}
            small={small}
            off={links.off}
            onOpen={onOpenOsd}
          />
        ))}
        foot={<OsdLine host={host} ratios={ratios} />}
      />
    </Box>
  )
}

/** Name and state of a frame. */
function FrameHead({ frame, layout }: Readonly<{ frame: ServerFrame; layout: SiteLayout | null }>) {
  const t = useTranslations('cephCockpit')
  const domain = useDomainLabel()
  const { site, outside } = frame
  const lost = site?.lost === true

  return (
    <>
      {(site || outside) && <Box component='i' className={outside ? 'ri-focus-3-line' : 'ri-building-line'} aria-hidden sx={{ fontSize: 17, color: lost ? 'error.main' : 'text.secondary' }} />}
      {(site || outside) && <Typography component='span' noWrap sx={{ fontSize: 14, fontWeight: 700, minWidth: 0 }}>{site?.name ?? t('overview.servers.unplaced')}</Typography>}
      {site && layout && <Typography component='span' variant='caption' sx={{ color: 'text.secondary', flex: 'none' }}>{domain(layout.type, 1)}</Typography>}
      {lost && <Typography component='span' noWrap sx={{ fontSize: 12.5, fontWeight: 600, color: 'error.main' }}>{t(site.nodesUp > 0 ? 'overview.sites.storageDown' : 'overview.sites.down')}</Typography>}
    </>
  )
}

interface Column {
  hosts: HostGroup[]
  links: ServerLinks[]
  lanes: Lane[]
}

/** One line per network over the columns it reaches, with its name and its subnets. */
function Buses({ nets, columns }: Readonly<{ nets: ClusterNet[]; columns: Column[] }>) {
  const t = useTranslations('cephCockpit')
  const label = useNetLabel(nets)
  const at = (column: number, x: number) => `calc((100% + ${GAP}px) * ${column / columns.length} + ${x}px)`
  const textLeft = lanesWidth(nets.length) + 4

  return nets.map((net, n) => {
    const first = Math.max(0, columns.findIndex(c => c.lanes[n].last >= 0))
    const last = Math.max(first, columns.findLastIndex(c => c.lanes[n].last >= 0))

    return (
      <Box key={net.id} data-testid='server-net' data-net={net.id}>
        <span style={{ position: 'absolute', height: 2, top: busY(n) - 1, left: at(first, laneX(n)), width: `calc((100% + ${GAP}px) * ${(last - first) / columns.length} + ${first === last ? textLeft - laneX(n) : 0}px)`, backgroundColor: hue(n) }} />
        <Box
          title={`${t('overview.servers.net', { uses: label(net) })} ${net.cidrs.join(', ')}`}
          sx={{ position: 'absolute', zIndex: 2, display: 'flex', gap: 0.5, bgcolor: 'background.paper', px: 1, fontSize: 12, lineHeight: '18px', whiteSpace: 'nowrap', color: 'text.secondary', ...TABULAR }}
          // Within its column: the lines of the next one would cross it.
          style={{ maxWidth: `calc((100% + ${GAP}px) / ${columns.length} - ${textLeft + GAP}px)`, top: busY(n) - 9, left: at(first, textLeft) }}
        >
          <Box component='span' sx={{ fontWeight: 700, color: 'text.primary', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{t('overview.servers.net', { uses: label(net) })}</Box>
          {net.cidrs.length > 0 && <span>{net.cidrs[0]}{net.cidrs.length > 1 && ` +${net.cidrs.length - 1}`}</span>}
        </Box>
      </Box>
    )
  })
}

function Drawing({ frames, networks, ...rest }: Readonly<Omit<ServerMapProps, 'conn'> & { frames: ServerFrame[]; networks: CephNetworks | null }>) {
  const { inventory, layout } = rest
  const t = useTranslations('cephCockpit')
  const nets = networks?.nets ?? []
  const busArea = nets.length > 0 ? busY(nets.length - 1) + 22 : 0
  const drawn = frames.map(frame => ({
    frame,
    columns: frame.columns.map((hosts): Column => {
      const links = hosts.map(h => serverLinks(h.name, inventory, networks))

      return { hosts, links, lanes: lanesOf(links, nets.length) }
    }),
  }))
  const columns = drawn.flatMap(d => d.columns)

  return (
    <Box sx={{ overflowX: 'auto', p: '1px' }}>
      <Box
        data-testid='server-map'
        sx={[hueVars, chassisVars, theme => ({ '--net-cut': (theme.vars ?? theme).palette.error.main, '--net-dead': (theme.vars ?? theme).palette.text.disabled })]}
        style={{ position: 'relative', display: 'grid', alignItems: 'start', columnGap: GAP, paddingTop: busArea, gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`, minWidth: columns.length * COLUMN_MIN }}
      >
        <Buses nets={nets} columns={columns} />
        {drawn.map(({ frame, columns: own }) => {
          const all = own.flatMap(c => c.links)
          const dead = frame.site?.lost === true && frame.site.nodesUp === 0

          return (
            <Box
              key={frame.site?.name ?? ''}
              data-testid='server-frame'
              data-site={frame.site?.name ?? ''}
              data-dead={dead ? 'true' : 'false'}
              sx={{ display: 'grid', gridTemplateColumns: 'subgrid', position: 'relative', borderRadius: 1.5, bgcolor: 'action.hover', outline: '1px solid', outlineOffset: '-1px', outlineColor: 'divider', ...(frame.outside && { outlineStyle: 'dashed' }), ...(dead && { outlineColor: 'error.main' }) }}
              style={{ gridColumn: `span ${own.length}` }}
            >
              {own.map((column, i) => (
                <Box key={column.hosts[0].name} data-testid='server-column' sx={{ position: 'relative', minWidth: 0 }}>
                  {column.lanes.map((lane, n) => lane.last >= 0 && (
                    <Box key={nets[n].id} aria-hidden>
                      <span style={{ ...wire(lane.live ? hue(n) : deadColor, lane.live, true), left: laneX(n) - 1, top: busY(n) - busArea, height: busArea - busY(n) + FRAME_HEAD - ROW_GAP }} />
                      <span style={{ position: 'absolute', zIndex: 2, left: laneX(n) - 4, top: busY(n) - busArea - 4, width: 8, height: 8, borderRadius: '50%', backgroundColor: hue(n) }} />
                    </Box>
                  ))}
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, pr: 1.5, minWidth: 0 }} style={{ height: FRAME_HEAD, paddingLeft: lanesWidth(nets.length) }}>
                    {i === 0 && <FrameHead frame={frame} layout={layout} />}
                    {i === own.length - 1 && <Typography component='span' variant='caption' sx={{ ml: 'auto', flex: 'none', color: 'text.secondary', ...TABULAR }}>{t('overview.servers.up', { up: all.filter(l => !l.off).length, total: all.length })}</Typography>}
                  </Box>
                  {column.hosts.map((h, row) => <Server key={h.name} {...rest} host={h} links={column.links[row]} nets={nets} lanes={column.lanes} row={row} />)}
                </Box>
              ))}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}

export default function ServerMap({ conn, ...props }: Readonly<ServerMapProps>) {
  const { inventory, layout } = props
  const t = useTranslations('cephCockpit')
  const online = (inventory.pveNodes ?? []).filter(n => inventory.pveNodeStatus?.[n] === 'online').sort((a, b) => a.localeCompare(b)).join(',')
  const { networks, loading, failed } = useCephNetworks(conn, online)
  const frames = useMemo(() => serverFrames(inventory, layout), [inventory, layout])

  if (loading) {
    return <Box data-testid='server-map-loading' sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 240 }}><CircularProgress size={28} /></Box>
  }

  const notes: ReactNode[] = failed && !networks
    ? [t('overview.servers.failed')]
    : [
        ...(networks?.unread.includes('ceph') ? [t('overview.servers.cephUnread')] : []),
        ...(networks?.unread.includes('corosync') ? [t('overview.servers.corosyncUnread')] : []),
      ]

  return (
    <>
      <Drawing {...props} frames={frames} networks={networks} />
      {notes.map(n => <Typography key={String(n)} variant='caption' component='p' data-testid='server-map-note' sx={{ color: 'warning.main', mt: 1.25 }}>{n}</Typography>)}
    </>
  )
}
