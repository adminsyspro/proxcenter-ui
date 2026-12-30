'use client'

import { useMemo, useState, type ReactNode } from 'react'
import { Alert, Box, Chip, IconButton, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { StatusIcon } from '@/app/(dashboard)/infrastructure/inventory/components/TreeIcons'
import { useMergedClusters } from '@/lib/microseg/useMerged'
import { useClusterIPFilter, useMicrosegDrifts } from '@/lib/microseg/useMicrosegLists'
import type { IPFilterGuest, MicrosegFlow, MicrosegSuggestion, MicrosegZone, SuggestionAction } from '@/lib/microseg/types'

import MicrosegErrorAlert from './MicrosegErrorAlert'
import { DirectionGlyph, ObservedKindGlyph, ResolveActions, outboundZoneAcceptTip, ServiceHits, useResolveSuggestions } from './observationParts'
import PanelSection, { LIST_ROW_SX, PanelFrame, usePanelSection } from './PanelSection'
import { PagedList, POLICY_PAGE_SIZE } from './PolicyPager'
import { SelectionTrafficChart, TOP_TITLE, TopSourcesList, TrafficSummaryLine, VolumeSummaryLine, useSelectionTraffic } from './SelectionTraffic'
import { MemberChangeChip, MemberOriginChip, rulePositions } from './ZoneRow'
import EgressChip, { useZoneEgress } from './EgressChip'
import ExpandDialog, { withCount, type DataTab } from './ExpandDialog'
import ZoneStateChip from './ZoneStateChip'
import { destinationName, sourceName } from './ObservationRow'
import { useGatewayName } from './useGatewayName'
import { useNamedNetworks } from './namedNetworksContext'
import { bareIp } from './zoneGraph'
import { ExpandAddButton, FlowsList, MemberAction, NewFlowButton, ZoneHeaderActions, useExceptionEditor, useFlowEditor } from './ZonePanelActions'
import { useMicrosegClusterWrite } from './microsegAccess'
import type { ZoneEdits } from './useZoneEdits'
import { useIgnoredDrifts } from './driftIgnore'
import { OneLine } from './dialogParts'
import { FILTER_STATE_VISUAL } from './IPFilterLines'
import { ipFilterAvailable, ipFilterByGuest, rowState } from './ipFilterModel'
import { flowsOfZone, memberId, type ZoneMember } from './zoneModel'
import { isFirewallOff, zoneDriftSignals, zoneSuggestions } from './zonePanelModel'
import ClusterChip from './ClusterChip'
import TruncatedText from './TruncatedText'

const FLOWS_PAGE_SIZE = 5

type Props = {
  zone: MicrosegZone
  members: ZoneMember[]
  /** False while the guest list is loading or failed. */
  membersKnown: boolean
  flows: MicrosegFlow[]
  zonesById: Map<string, MicrosegZone>
  /** The writes on the draft (zone, state, members, flows, exceptions). */
  edits: ZoneEdits
  onClose: () => void
  onAssign: () => void
  /** Enters the zone on the map (its guests and what they exchange); absent when the map is already inside it. */
  onInside?: () => void
  connectionId: string
  /** The draft version the suggestions are resolved against. */
  version: number
  /** The pending observed flows the map holds. */
  suggestions: MicrosegSuggestion[]
  reloadPolicy: () => Promise<unknown>
  reloadSuggestions: () => Promise<unknown>
  onResolved: (action: SuggestionAction) => void
  /** Opens the Drifts sub-tab on this zone's drifts. */
  onOpenDrifts?: (zoneId: string) => void
  /** The map read only the first `limit` pending observed flows: the suggestions may miss some. */
  partialLimit?: number | null
  /** The guest name of each address the inventory knows, to name the destination of an outbound row. */
  peers?: ReadonlyMap<string, string>
  /** Names a cluster; given only when the policy is shared: each member line then shows its cluster chip after its glyph. */
  clusterName?: (id: string) => string
  /** One line above the members when some cluster's guests could not be read: the list is not complete. */
  membersNote?: ReactNode
}

const NO_CLUSTERS: string[] = []

/** The mark of a member the IP filter of the policy does not filter (left out, no known address, a list made by hand), its reason in the tooltip. */
function MemberFilterMark({ row }: Readonly<{ row: IPFilterGuest }>) {
  const t = useTranslations('microsegPilot.ipFilter.memberTip')
  const state = rowState(row)
  if (state !== 'excluded' && state !== 'manual' && state !== 'noAddress') return null
  const visual = FILTER_STATE_VISUAL[state]
  const tip = t(state)
  return (
    <Tooltip title={tip}>
      <Box component='i' className={visual.icon} data-testid='member-ipfilter' aria-label={tip} sx={{ color: visual.tone, flexShrink: 0 }} />
    </Tooltip>
  )
}

function MemberLine({ member, zoneId, edits, firewallOff, cluster, ipFilter }: { member: ZoneMember; zoneId: string; edits: ZoneEdits; firewallOff: boolean; cluster?: string; ipFilter?: IPFilterGuest }) {
  const t = useTranslations('microsegPilot.overview.panel')
  const tsec = useTranslations('microsegPilot.overview.sections')
  const { guest, ref } = member
  const name = guest?.name ?? `${ref.type}/${ref.vmid}`
  const positions = useMemo(() => rulePositions(edits.policy.assignments), [edits.policy.assignments])
  return (
    <Box role='listitem' aria-label={name} sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, ...LIST_ROW_SX }}>
      {guest
        ? (
          <Tooltip title={guest.status === 'running' ? tsec('memberRunning') : tsec('memberStopped')}>
            <span style={{ display: 'inline-flex' }}><StatusIcon type='vm' vmType={guest.type} status={guest.status} /></span>
          </Tooltip>
        )
        : <i className='ri-question-line' style={{ opacity: 0.6 }} />}
      {cluster !== undefined && <ClusterChip connectionId={member.connectionId} name={cluster} compact />}
      {firewallOff && (
        <Tooltip title={tsec('memberFirewallOff')}>
          <i className='ri-shield-flash-line' data-testid='member-firewall-off' style={{ color: 'var(--mui-palette-error-main)', flexShrink: 0 }} aria-label={tsec('memberFirewallOff')} />
        </Tooltip>
      )}
      {ipFilter && <MemberFilterMark row={ipFilter} />}
      <TruncatedText text={name} sx={{ flex: '0 1 auto' }} />
      <Typography noWrap variant='body2' sx={{ color: 'text.secondary', flex: '1 1 0', minWidth: 0 }}>{`${ref.vmid} · ${ref.node}`}</Typography>
      {member.pending && <Chip size='small' color='warning' variant='outlined' label={t('pending')} sx={{ flexShrink: 0 }} />}
      <MemberOriginChip member={member} positions={positions} />
      <MemberChangeChip member={member} />
      <MemberAction member={member} zoneId={zoneId} edits={edits} />
    </Box>
  )
}

/** A pending suggestion towards the zone on one line: kind, source, service and hits, the ways out of Observation. */
function SuggestionLine({ suggestion: s, zonesById, peers, busy, onResolve }: {
  suggestion: MicrosegSuggestion
  zonesById: Map<string, MicrosegZone>
  peers?: ReadonlyMap<string, string>
  busy: boolean
  onResolve: (action: SuggestionAction, prefixLen?: number) => void
}) {
  const to = useTranslations('microsegPilot.observation')
  const gatewayName = useGatewayName(zonesById.values())
  const networks = useNamedNetworks()
  // The peer of an inbound row is its source, the peer of an outbound row (emitted by this zone) is its destination.
  const source = s.direction === 'out'
    ? destinationName(s, zonesById, ip => peers?.get(bareIp(ip)) ?? gatewayName(ip), to as (key: string) => string)
    : sourceName(s, zonesById, to as (key: string) => string, gatewayName, networks)
  return (
    <Box role='listitem' aria-label={source} data-suggestion={s.id} sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, ...LIST_ROW_SX }}>
      <DirectionGlyph direction={s.direction} />
      <ObservedKindGlyph kind={s.kind} />
      <TruncatedText text={source} fontWeight={600} sx={{ flex: '1 1 0', minWidth: 0 }} />
      <ServiceHits suggestion={s} />
      <ResolveActions suggestion={s} busy={busy} onResolve={onResolve} acceptTip={outboundZoneAcceptTip(to, s, s.src_zone_id ? zonesById.get(s.src_zone_id)?.name ?? to('deletedZone') : s.src_ip || to('unknownEndpoint'), s.dst_zone_id ? zonesById.get(s.dst_zone_id)?.name ?? to('deletedZone') : '')} />
    </Box>
  )
}

type WorkProps = Omit<Props, 'onClose'> & {
  /** The member errors show here; the Policy sub-tab says them above its zones already. */
  memberErrors?: boolean
}

/**
 * What the zone panel shows, shared by the panel of the map and the details of a zone card on the Policy sub-tab: the
 * observed traffic and its top sources, then the pending suggestions, the members, the exceptions and the flows in
 * and out, all editable in place, with the bodies again for the expanded dialog.
 */
export function useZoneWork({
  zone, members, membersKnown, flows, zonesById, edits, onAssign,
  connectionId, version, suggestions, reloadPolicy, reloadSuggestions, onResolved, partialLimit = null, peers, memberErrors = true, clusterName, membersNote,
}: WorkProps) {
  const t = useTranslations('microsegPilot.overview.panel')
  const tz = useTranslations('microsegPilot.overview.zonePanel')
  const tsec = useTranslations('microsegPilot.overview.sections')
  const ts = useTranslations('microsegPilot.policy.zone')
  const tt = useTranslations('microsegPilot.overview.target.panel')
  const te = useTranslations('microsegPilot.policy.exceptions')
  // Members are written on each guest's cluster: the right on one cluster of the policy opens the assignment.
  const { canWriteSome: canAssign } = useMicrosegClusterWrite()
  const editor = useFlowEditor(edits)
  const exceptions = useExceptionEditor(edits, zone, members, membersKnown)
  const { incoming, outgoing } = flowsOfZone(zone.id, flows)
  const zones = useMemo(() => [...zonesById.values()], [zonesById])
  // The map reads every pending observed flow, outbound ones included: the readiness needs no read of its own, unless that read was cut (partialLimit).
  const { state: egress, ready: egressReady } = useZoneEgress(zone, suggestions, edits.readyAfterHours, partialLimit !== null)
  const trafficSection = usePanelSection('zone.traffic')
  const sourcesSection = usePanelSection('zone.sources')
  // Nothing is read for the chart while both sections it feeds are folded.
  const traffic = useSelectionTraffic(connectionId, zones, { kind: 'zone', zone }, trafficSection[0] || sourcesSection[0])
  const { data: drifts } = useMicrosegDrifts(connectionId, { once: true })
  const { ignored } = useIgnoredDrifts(connectionId)
  // The drifts are those of this connection: they concern its members only.
  const signals = useMemo(
    () => zoneDriftSignals(zone, members, drifts?.computed ? drifts.drifts : null, zones, ignored, connectionId),
    [zone, members, drifts, zones, ignored, connectionId],
  )
  // The IP filter of the members: one read per cluster that holds a member (the engine's memory), none on an
  // orchestrator that does not know the filter. Only the members of a policy that filters get a mark.
  const filterKey = ipFilterAvailable(edits.policy) ? [...new Set(members.map(m => m.connectionId))].sort((a, b) => a.localeCompare(b)).join('\n') : ''
  const filterClusters = useMemo(() => (filterKey ? filterKey.split('\n') : NO_CLUSTERS), [filterKey])
  const filterReads = useMergedClusters(filterClusters, useClusterIPFilter)
  const filterRows = useMemo(() => ipFilterByGuest(filterReads.byCluster), [filterReads.byCluster])
  const pending = useMemo(() => zoneSuggestions(suggestions, zone.id), [suggestions, zone.id])
  const { busy, failure, clearFailure, resolve } = useResolveSuggestions(connectionId, version, reloadPolicy, reloadSuggestions)

  async function resolveOne(id: string, action: SuggestionAction, prefixLen?: number) {
    const outcome = await resolve([id], action, prefixLen)
    if (outcome?.resolved) onResolved(action)
  }

  // `tall`: the chart taller than in the map panel (the Policy sub-tab's details, the Top list beside it).
  const chartSection = (tall: boolean) => (
    <PanelSection id='zone.traffic' icon='ri-line-chart-line' title={tsec('traffic')} state={trafficSection}>
      <SelectionTrafficChart traffic={traffic} tall={tall} />
      <TrafficSummaryLine traffic={traffic} />
      <VolumeSummaryLine traffic={traffic} />
    </PanelSection>
  )
  const topSection = (
    <PanelSection
      id='zone.sources'
      icon='ri-bar-chart-horizontal-line'
      title={tsec(TOP_TITLE[traffic.direction])}
      count={traffic.phase === 'ready' ? traffic.summary.count : null}
      state={sourcesSection}
    >
      <TopSourcesList top={traffic.summary.top} phase={traffic.phase} mode={traffic.direction} />
    </PanelSection>
  )
  const trafficSections = <>{chartSection(false)}{topSection}</>
  const tallChart = chartSection(true)

  const suggestionsBody = (size = FLOWS_PAGE_SIZE) => (
    <>
      {failure && <Alert severity='error' onClose={clearFailure} sx={{ mb: 1 }}>{failure}</Alert>}
      {partialLimit !== null && <OneLine text={tt('partial', { count: partialLimit })} />}
      {pending.length === 0 && <Typography variant='body2' sx={{ color: 'text.disabled' }}>{tsec('suggestionsEmpty')}</Typography>}
      <PagedList items={pending} size={size} render={rows => (
        <Box role='list'>
          {rows.map(s => (
            <SuggestionLine key={s.id} suggestion={s} zonesById={zonesById} peers={peers} busy={busy} onResolve={(action, prefixLen) => { void resolveOne(s.id, action, prefixLen) }} />
          ))}
        </Box>
      )} />
    </>
  )
  const membersBody = (size = POLICY_PAGE_SIZE) => (
    <>
      {memberErrors && edits.memberError != null && <MicrosegErrorAlert error={edits.memberError} onClose={edits.clearMemberError} />}
      {!membersKnown && <Typography variant='body2' sx={{ color: 'text.disabled' }}>{t('membersUnknown')}</Typography>}
      {membersKnown && membersNote}
      {membersKnown && members.length === 0 && <Typography variant='body2' sx={{ color: 'text.disabled' }}>{t('noMembers')}</Typography>}
      <PagedList items={members} size={size} render={rows => (
        <Box role='list'>
          {rows.map(m => (
            <MemberLine
              key={memberId(m)}
              member={m}
              zoneId={zone.id}
              edits={edits}
              firewallOff={isFirewallOff(signals, m)}
              ipFilter={filterRows.get(memberId(m))}
              cluster={clusterName?.(m.connectionId)}
            />
          ))}
        </Box>
      )} />
    </>
  )
  const newIncoming = <NewFlowButton label={tz('newIncoming')} onClick={() => editor.create({ dst_zone_id: zone.id })} />
  const newOutgoing = <NewFlowButton label={tz('newOutgoing')} onClick={() => editor.create({ src_zone_id: zone.id })} />
  const newException = <NewFlowButton label={te('add')} allowed={exceptions.canCreate} onClick={exceptions.create} />
  const exceptionsBody = (size = FLOWS_PAGE_SIZE) => exceptions.list(size)
  const incomingBody = (size = FLOWS_PAGE_SIZE) => <FlowsList flows={incoming} zonesById={zonesById} editor={editor} size={size} />
  const outgoingBody = (size = FLOWS_PAGE_SIZE) => <FlowsList flows={outgoing} zonesById={zonesById} editor={editor} size={size} />

  // In the map panel one after the other; on the Policy sub-tab the members and exceptions go under the chart.
  const suggestionsSection = <PanelSection id='zone.suggestions' icon='ri-lightbulb-flash-line' title={tsec('suggestions')} count={pending.length}>{suggestionsBody()}</PanelSection>
  const memberSections = (
    <>
      <PanelSection id='zone.members' icon='ri-computer-line' title={t('members')} count={membersKnown ? members.length : null}>{membersBody()}</PanelSection>
      <PanelSection id='zone.exceptions' icon='ri-shield-user-line' title={te('title')} count={exceptions.count} action={newException}>{exceptionsBody()}</PanelSection>
    </>
  )
  const flowSections = (
    <>
      <PanelSection id='zone.incoming' icon='ri-login-box-line' title={ts('incoming')} count={incoming.length} action={newIncoming}>{incomingBody()}</PanelSection>
      <PanelSection id='zone.outgoing' icon='ri-logout-box-r-line' title={ts('outgoing')} count={outgoing.length} action={newOutgoing}>{outgoingBody()}</PanelSection>
    </>
  )
  const dataSections = <>{suggestionsSection}{memberSections}{flowSections}</>

  // The same bodies in the dialog, one sub-tab each, the count in the label and the add button above the flows.
  const dataTabs: DataTab[] = [
    { id: 'suggestions', label: withCount(tz('subSuggestions'), pending.length), content: suggestionsBody },
    { id: 'members', label: withCount(tz('subMembers'), membersKnown ? members.length : null), action: <ExpandAddButton label={tz('addMembers')} allowed={canAssign} onClick={onAssign} />, content: membersBody },
    { id: 'exceptions', label: withCount(te('title'), exceptions.count), action: <ExpandAddButton label={te('add')} allowed={exceptions.canCreate} onClick={exceptions.create} />, content: exceptionsBody },
    { id: 'incoming', label: withCount(tz('subIncoming'), incoming.length), action: <ExpandAddButton label={tz('addFlow')} onClick={() => editor.create({ dst_zone_id: zone.id })} />, content: incomingBody },
    { id: 'outgoing', label: withCount(tz('subOutgoing'), outgoing.length), action: <ExpandAddButton label={tz('addFlow')} onClick={() => editor.create({ src_zone_id: zone.id })} />, content: outgoingBody },
  ]

  const dialogs = <>{editor.dialogs}{exceptions.dialogs}</>

  return { trafficSections, tallChart, topSection, dataSections, suggestionsSection, memberSections, flowSections, dataTabs, dialogs, signals, egress, egressReady }
}

/**
 * The zone clicked on the map, as tall as the map with its body scrolling, in foldable sections (remembered per
 * browser): the observed traffic over time (the Dashboard's chart filtered on this zone, inbound or outbound, with a
 * one-line summary), its top sources (or destinations), the pending suggestions towards it (resolved as in
 * Observation), its members (ten per page; NIC firewall off and stopped told on each), its exceptions, the flows in
 * and out, all editable in place. A chip in the header says the zone's drifts and opens the Drifts sub-tab on them. The engine's
 * drifts are read once per selection (the Drifts sub-tab's key), no refresh on focus.
 */
export default function ZonePanel(props: Props) {
  const { zone, onClose, onAssign, onInside, edits, connectionId, onOpenDrifts } = props
  const t = useTranslations('microsegPilot.overview.panel')
  const tz = useTranslations('microsegPilot.overview.zonePanel')
  const tsec = useTranslations('microsegPilot.overview.sections')
  const { trafficSections, dataSections, dataTabs, dialogs, signals, egress, egressReady } = useZoneWork(props)
  const [expanded, setExpanded] = useState(false)

  const header = (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
        <i className='ri-shield-fill' style={{ fontSize: 18, color: zone.color || undefined, flexShrink: 0 }} />
        <TruncatedText text={zone.name} fontWeight={600} sx={{ flex: '0 1 auto', minWidth: 0 }} />
        {!!signals?.count && (
          <Chip
            size='small'
            color='warning'
            variant='outlined'
            data-testid='zone-drifts-chip'
            icon={<i className='ri-error-warning-line' />}
            label={tsec('drifts', { count: signals.count })}
            onClick={onOpenDrifts ? () => onOpenDrifts(zone.id) : undefined}
            sx={{ flexShrink: 0 }}
          />
        )}
        {/* One row: the states as icons (their words in the tooltips), the actions, enlarge and close; spread over the
            room of the default width, kept together at the right of a widened panel. */}
        <Box data-testid='zone-panel-controls' sx={{ flex: '1 0 auto', maxWidth: 340, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 0.25, ml: 'auto', pl: 1 }}>
          <ZoneStateChip state={zone.state} iconOnly />
          <EgressChip state={egress} ready={egressReady} iconOnly />
          <ZoneHeaderActions zone={zone} edits={edits} onAssign={onAssign} onDeleted={onClose} spread />
          {onInside && (
            <Tooltip title={tz('inside')}>
              <IconButton size='small' aria-label={tz('inside')} onClick={onInside}><i className='ri-zoom-in-line' /></IconButton>
            </Tooltip>
          )}
          <IconButton size='small' aria-label={tz('expand')} onClick={() => setExpanded(true)}><i className='ri-fullscreen-line' /></IconButton>
          <IconButton size='small' aria-label={t('close')} onClick={onClose}><i className='ri-close-line' /></IconButton>
        </Box>
      </Box>
      {zone.label && <TruncatedText text={zone.label} variant='body2' color='text.secondary' sx={{ mt: 0.5, minWidth: 0 }} />}
    </>
  )

  return (
    <PanelFrame label={t('label', { name: zone.name })} width={400} header={header}>
      {trafficSections}
      {dataSections}
      {dialogs}
      {expanded && (
        <ExpandDialog
          scope={{
            label: tz('detailsTitle', { name: zone.name }),
            lead: <i className='ri-shield-fill' style={{ fontSize: 20, color: zone.color || undefined }} />,
            title: tz('detailsTitle', { name: zone.name }),
            subtitle: <Typography component='span' variant='body2' noWrap sx={{ color: 'text.secondary', minWidth: 0 }}>{zone.label}</Typography>,
            chips: <><ZoneStateChip state={zone.state} /><EgressChip state={egress} ready={egressReady} /></>,
            keepEvent: e => e.zone === zone.name || e.src_zone === zone.name,
            logsEmpty: tz('logsEmpty'),
          }}
          connectionId={connectionId}
          traffic={trafficSections}
          dataTabs={dataTabs}
          onClose={() => setExpanded(false)}
        />
      )}
    </PanelFrame>
  )
}
