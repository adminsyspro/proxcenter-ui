'use client'

import { createContext, useContext, useMemo, useState } from 'react'
import { Box, Tooltip, Typography } from '@mui/material'
import { useFormatter, useTranslations } from 'next-intl'

import type { GuestType, MicrosegEvent, MicrosegZone } from '@/lib/microseg/types'
import { addVolume, mergeVolume, volumeText, type VolumeFigure } from '@/lib/microseg/volume'

import type { BlockPhase } from '../dashboardModel'
import { zoneSeries } from '../dashboardPosture'
import { alignTimelines, stepMsOf, topSources, volumeTimeline, type PostureTimeline, type SourceTotal, type TimelineRange, type TimelineVerdict } from '../postureTimeline'
import TrafficTimeline, { type TimelineDirection } from '../TrafficTimeline'
import { useSliceName } from '../TrafficByZone'
import { useTimelineRange } from '../useTimelineRange'
import { usePolicyVolume } from '../usePolicyReads'
import { useTrafficTimeline } from '../useTrafficTimeline'
import { objectDotSx } from './objectColour'
import { LIST_ROW_SX } from './PanelSection'
import { bareIp } from './zoneGraph'
import TruncatedText from './TruncatedText'

/**
 * The range of the map a panel is opened from (its period, "whenever" as 7 days): the panel starts on it, so that its
 * chart covers what the map and its tooltips show, and opens on the Volume when sFlow measures it. Changed in the
 * panel, it stays the panel's (the range remembered by the browser is the Dashboard's). Null out of a map.
 */
export const MapRangeContext = createContext<TimelineRange | null>(null)

/**
 * The clusters whose traffic a panel reads, the tab's connection first: on a shared policy each cluster logs the
 * traffic of its own guests only, so a zone or a pair of zones is read on every one of them and summed. Given by the
 * map and the Policy sub-tab; null (the connection alone) elsewhere.
 */
export const TrafficClustersContext = createContext<readonly string[] | null>(null)

const NO_IDS: readonly string[] = []

/** Sources (or destinations) listed in the panel; the header counts them all. */
const TOP_SOURCES = 5

/**
 * What a map panel charts: a zone (the flows logged in it), a pair of zones (inbound what the receiver logged from the
 * emitter, outbound what the emitter logged towards the receiver; '' for an end in no zone) or a guest (its events in
 * the orchestrator's memory).
 */
export type TrafficSelection =
  | { kind: 'zone'; zone: MicrosegZone }
  | { kind: 'pair'; emitter: string; receiver: string }
  /** `connectionId`: the guest's own cluster, the one that logs its traffic (the tab's connection when absent). */
  | { kind: 'guest'; type: GuestType; vmid: number; ips: readonly string[]; connectionId?: string }


/**
 * The traffic over time of a map panel's selection, the Dashboard's chart filtered on it: for a zone the persisted
 * history of the range (the ring asked with `zone=` when the history is not served), stacked by source zone; for a
 * guest the events of its VMID in the ring. Inbound (by source zone) or outbound (the flows it emitted, by destination
 * zone). Also the same over every verdict, for the summary and the top sources. The range is
 * the Dashboard's, remembered per browser. `enabled` false reads nothing (its sections are folded). No Proxmox call.
 */
/** One direction's figures over every verdict: its total, its ranked groups, would be blocked and blocked. */
function summaryOf(build: (v: TimelineVerdict) => PostureTimeline) {
  const all = build('all')
  return { total: all.total, ranked: topSources(all, Number.POSITIVE_INFINITY), wouldBlock: build('would_block').total, blocked: build('blocked').total }
}

/** A group of the Top list, with the direction it was seen in (Both mode lists sources and destinations together). */
export type TopEntry = SourceTotal & { dir: 'in' | 'out' }

export function useSelectionTraffic(connectionId: string, zones: MicrosegZone[], selection: TrafficSelection, enabled = true) {
  const [verdict, setVerdict] = useState<TimelineVerdict>('all')
  const mapRange = useContext(MapRangeContext)
  const [stored, setStored] = useTimelineRange()
  const [own, setOwn] = useState<TimelineRange | null>(mapRange)
  const range = own ?? stored
  const setRange = mapRange ? setOwn : setStored
  // Both on every opening of a panel: the choice is not remembered.
  const [direction, setDirection] = useState<TimelineDirection>('both')
  const slices = useMemo(() => zoneSeries(zones), [zones])
  const guestType = selection.kind === 'guest' ? selection.type : null
  const guestVmid = selection.kind === 'guest' ? selection.vmid : null
  const guestIps = selection.kind === 'guest' ? selection.ips.map(bareIp).sort((a, b) => a.localeCompare(b)).join(',') : ''
  // A guest: inbound, the events it logged (its VMID); outbound, the events whose source is one of its addresses.
  const keepIn = useMemo(() => (guestVmid === null ? null : (e: MicrosegEvent) => e.vmid === guestVmid && e.type === guestType), [guestType, guestVmid])
  const keepOut = useMemo(() => {
    if (guestVmid === null) return null
    const mine = new Set(guestIps ? guestIps.split(',') : [])
    return (e: MicrosegEvent) => mine.has(bareIp(e.src_ip))
  }, [guestVmid, guestIps])
  const zone = selection.kind === 'zone' ? selection.zone : null
  const emitter = selection.kind === 'pair' ? selection.emitter : null
  const receiver = selection.kind === 'pair' ? selection.receiver : null
  const pair = useMemo(() => (emitter === null || receiver === null ? null : { emitter, receiver }), [emitter, receiver])
  // A zone or a pair: every cluster of the policy the panel is given. A guest: its own cluster (its VMID may exist on another).
  const group = useContext(TrafficClustersContext)
  const guestCluster = selection.kind === 'guest' ? selection.connectionId || connectionId : null
  const groupKey = (group && group.length > 0 ? group : [connectionId]).join('|')
  const readIds = useMemo(() => {
    if (!enabled) return NO_IDS
    return guestCluster === null ? groupKey.split('|') : [guestCluster]
  }, [enabled, guestCluster, groupKey])
  const connection = readIds[0] ?? null
  const clusters = readIds.length > 1 ? readIds : undefined
  // Both directions are read: the same history answer, or the ring the panel holds (inbound of a zone asks `zone=`).
  const inbound = useTrafficTimeline({ connection, zones, slices, groupBy: 'zone', verdict, range, zone, pair, keep: keepIn, clusters })
  const outbound = useTrafficTimeline({ connection, zones, slices, groupBy: 'dstzone', verdict, range, zone, pair, keep: keepOut, clusters })
  // What sFlow measured for the selection over the range (a zone or a pair: the volume is kept per pair of zones, not
  // per guest), each cluster read and summed, only those sFlow measures; null otherwise, the chart then shows the hits only.
  const volumes = usePolicyVolume(guestCluster === null ? readIds : NO_IDS, range)
  const merged = useMemo(() => {
    const step = stepMsOf(volumes.range) / 1000
    return mergeVolume(readIds.flatMap(id => { const a = volumes.byCluster[id]; return a && a.step === step ? [a] : [] }))
  }, [volumes, readIds])
  const volume = useMemo(() => {
    if (!merged?.covered) return null
    const out = direction === 'out'
    return volumeTimeline({ volume: merged, range: volumes.range, zones, slices, by: out ? 'dst' : 'src', pair, zone: zone ? zone.name : null })
  }, [merged, volumes.range, direction, zones, slices, pair, zone])
  const volumeTotals = useMemo(() => {
    const answer = merged
    if (!answer?.covered || !volume) return null
    const keep = (b: { src_zone: string; dst_zone: string }) => {
      const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
      if (pair) return same(b.src_zone, pair.emitter) && same(b.dst_zone, pair.receiver)
      if (!zone) return true
      return direction === 'out' ? same(b.src_zone, zone.name) : same(b.dst_zone, zone.name)
    }
    const sum: VolumeFigure = { bytes: 0, packets: 0 }
    for (const b of answer.buckets) if (keep(b)) addVolume(sum, b)
    return sum
  }, [merged, volume, pair, zone, direction])
  const inSummary = useMemo(() => summaryOf(inbound.build), [inbound.build])
  const outSummary = useMemo(() => summaryOf(outbound.build), [outbound.build])
  const aligned = useMemo(() => alignTimelines(inbound.timeline, outbound.timeline), [inbound.timeline, outbound.timeline])

  const both = direction === 'both'
  const one = direction === 'out' ? outSummary : inSummary
  const top: TopEntry[] = both
    ? [...inSummary.ranked.map(s => ({ ...s, dir: 'in' as const })), ...outSummary.ranked.map(s => ({ ...s, dir: 'out' as const }))]
      .sort((x, y) => y.hits - x.hits || (x.dir < y.dir ? -1 : 1))
    : one.ranked.map(s => ({ ...s, dir: direction === 'out' ? 'out' as const : 'in' as const }))
  const summary = {
    total: both ? inSummary.total + outSummary.total : one.total,
    top: top.slice(0, TOP_SOURCES),
    count: top.length,
    wouldBlock: one.wouldBlock,
    blocked: one.blocked,
    inbound: inSummary,
    outbound: outSummary,
  }
  let timeline = inbound.timeline
  if (both) timeline = aligned.above
  else if (direction === 'out') timeline = outbound.timeline
  const answer = direction === 'out' ? outbound.answer : inbound.answer
  // A cluster of a shared policy that has not answered yet: the sum would be partial, nothing is drawn until it does.
  let pending = inbound.pending || outbound.pending
  if (direction === 'in') pending = inbound.pending
  else if (direction === 'out') pending = outbound.pending
  let phase: BlockPhase = 'loading'
  if (answer.data && !pending) phase = 'ready'
  else if (answer.error) phase = 'unavailable'
  // Empty one way, traffic the other: the panel says so (none in Both).
  let otherTotal = 0
  if (direction === 'in') otherTotal = outSummary.total
  else if (direction === 'out') otherTotal = inSummary.total
  return {
    timeline, mirror: both ? aligned.below : null, summary, phase, rangeLock: inbound.rangeLock, verdict, setVerdict, range, setRange, fromMap: mapRange !== null,
    direction, setDirection, memoryOnly: guestVmid !== null, otherTotal, volume, volumeTotals,
  }
}

export type SelectionTrafficState = ReturnType<typeof useSelectionTraffic>

/**
 * The compact chart of a panel section (its header is the title): verdict toggle, range chips for a zone. `tall`: the
 * chart at a set height, taller than in a map panel (the Policy sub-tab's zone details).
 */
export function SelectionTrafficChart({ traffic, emptyText, tall = false }: { traffic: SelectionTrafficState; emptyText?: string; tall?: boolean }) {
  const t = useTranslations('microsegPilot.overview.sections')
  // Nothing in any verdict: no verdict to pick (a verdict that empties the chart keeps its toggle to go back).
  const nothing = traffic.phase === 'ready' && traffic.summary.total === 0
  // Empty this way, traffic the other way: say so, with a way to it.
  const inbound = traffic.direction === 'in'
  const hint = nothing && traffic.otherTotal > 0
  const text = hint ? t(inbound ? 'emptyInboundHint' : 'emptyOutboundHint', { count: traffic.otherTotal }) : emptyText
  const action = hint ? { label: t(inbound ? 'showOutbound' : 'showInbound'), onClick: () => traffic.setDirection(inbound ? 'out' : 'in') } : undefined
  return (
    <TrafficTimeline
      emptyText={text}
      emptyAction={action}
      mirror={traffic.mirror}
      hideVerdict={nothing}
      compact
      tall={tall}
      phase={traffic.phase}
      timeline={traffic.timeline}
      verdict={traffic.verdict}
      onVerdict={traffic.setVerdict}
      range={traffic.range}
      onRange={traffic.setRange}
      rangeLock={traffic.rangeLock}
      showRange={!traffic.memoryOnly}
      direction={traffic.direction}
      onDirection={traffic.setDirection}
      volume={traffic.volume}
      volumeFirst={traffic.fromMap}
    />
  )
}

/** One line under the chart, when sFlow measures the selection: its bytes and packets over the range. */
export function VolumeSummaryLine({ traffic }: { traffic: SelectionTrafficState }) {
  const t = useTranslations('microsegPilot.overview.sections')
  const format = useFormatter()
  if (!traffic.volumeTotals) return null
  const text = t('volumeSummary', { bytes: volumeText(traffic.volumeTotals, 1), packets: format.number(traffic.volumeTotals.packets) })
  return <Typography variant='body2' sx={{ color: 'text.secondary' }} noWrap data-testid='volume-summary'>{text}</Typography>
}

/** One line under the zone's chart: hits of the range, the top source and its share, would be blocked vs blocked. */
export function TrafficSummaryLine({ traffic }: { traffic: SelectionTrafficState }) {
  const t = useTranslations('microsegPilot.overview.sections')
  const nameOf = useSliceName()
  if (traffic.phase !== 'ready') return null
  let text: string
  if (traffic.direction === 'both') {
    const side = (part: typeof traffic.summary.inbound, plain: string, withTop: string) => {
      const first = part.ranked[0]
      return part.total > 0 && first
        ? t(withTop, { count: part.total, source: nameOf(first), share: Math.round(first.share) })
        : t(plain, { count: part.total })
    }
    text = `${side(traffic.summary.inbound, 'summaryBothIn', 'summaryBothInTop')} · ${side(traffic.summary.outbound, 'summaryBothOut', 'summaryBothOutTop')}`
  } else {
    const { total, top, wouldBlock, blocked } = traffic.summary
    const key = traffic.direction === 'out' ? 'summaryOut' : 'summary'
    text = total > 0 && top[0]
      ? t(key, { hits: total, source: nameOf(top[0]), share: Math.round(top[0].share), wouldBlock, blocked })
      : t('summaryNone')
  }
  // Outbound, "blocked" also counts what the destination zone blocks at its inbound: the tooltip says so.
  const help = traffic.direction === 'out' && traffic.summary.total > 0 ? t('summaryOutBlockedHelp') : null
  return (
    <Tooltip title={help ? <>{text}<br />{help}</> : text}>
      <Typography variant='body2' noWrap data-testid='traffic-summary' sx={{ color: 'text.secondary', mt: 1 }}>{text}</Typography>
    </Tooltip>
  )
}

const EMPTY_KEY: Record<TimelineDirection, string> = { both: 'topBothEmpty', in: 'topSourcesEmpty', out: 'topDestinationsEmpty' }
/** The title of the Top section in each direction. */
export const TOP_TITLE: Record<TimelineDirection, string> = { both: 'topBoth', in: 'topSources', out: 'topDestinations' }

/**
 * The busiest sources (inbound), destinations (outbound) or both of the zone over the range: dot, name, hits, share;
 * one line each. Both: a glyph tells the direction (into the zone from a source, from the zone to a destination).
 */
export function TopSourcesList({ top, phase, mode = 'in' }: { top: TopEntry[]; phase: BlockPhase; mode?: TimelineDirection }) {
  const t = useTranslations('microsegPilot.overview.sections')
  const format = useFormatter()
  const nameOf = useSliceName()
  if (phase !== 'ready') return null
  if (!top.length) return <Typography variant='body2' sx={{ color: 'text.disabled' }}>{t(EMPTY_KEY[mode])}</Typography>
  const both = mode === 'both'
  return (
    <Box role='list'>
      {top.map(s => {
        const name = nameOf(s)
        const where = s.dir === 'in' ? t('fromInto', { name }) : t('toFrom', { name })
        return (
          <Box role='listitem' key={`${s.dir}:${s.key}`} data-source={both ? `${s.dir}:${s.key}` : s.key} sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, ...LIST_ROW_SX }}>
            {both && (
              <Tooltip title={where}>
                <i className={s.dir === 'in' ? 'ri-arrow-right-down-line' : 'ri-arrow-right-up-line'} aria-label={where} style={{ flexShrink: 0, opacity: 0.8 }} />
              </Tooltip>
            )}
            <Box sx={objectDotSx(s.color)} />
            <TruncatedText text={name} title={both ? where : name} sx={{ flex: '1 1 0', minWidth: 0 }} />
            <Typography variant='body2' sx={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{format.number(s.hits)}</Typography>
            <Typography variant='caption' sx={{ color: 'text.secondary', flexShrink: 0, width: 40, textAlign: 'right' }}>{`${Math.round(s.share)}%`}</Typography>
          </Box>
        )
      })}
    </Box>
  )
}
