'use client'

import { useCallback, useContext, useMemo, useState } from 'react'
import { Box, Button } from '@mui/material'
import { useTranslations } from 'next-intl'

import { selectionText } from '@/lib/microseg/flowSide'
import type { MicrosegSelection, MicrosegZone, ZoneState } from '@/lib/microseg/types'
import { clustersToRead, useMergedClusters } from '@/lib/microseg/useMerged'
import { useCachedMicrosegStatus } from '@/lib/microseg/useMicrosegStatus'

import AssignGuestsDialog from './AssignGuestsDialog'
import AssignmentRulesSection from './AssignmentRulesSection'
import SelectionsSection from './SelectionsSection'
import { SelectionsProvider } from './selectionsContext'
import { zoneDeleteBody } from './exceptionModel'
import { shownClusterName } from './ClusterRunRow'
import { useDialogAction } from './dialogParts'
import FlowTable from './FlowTable'
import MicrosegConfirmDialog from './MicrosegConfirmDialog'
import MicrosegErrorAlert from './MicrosegErrorAlert'
import { MicrosegActionsSlot, SlotActions } from './microsegAccess'
import { POLICY_SECTIONS, type MicrosegSubTabProps, type PolicySection } from './microsegTabTypes'
import PolicySectionBar, { changedSections } from './PolicySectionBar'
import { useStoredChoice } from './useStoredChoice'
import ZoneDialog from './ZoneDialog'
import { zoneGateOf } from './zoneGate'
import type { ZoneFormValues } from './zoneForm'
import ZoneList from './ZoneList'
import { RulePositionsContext, rulePositions } from './ZoneRow'
import { ZoneStateConfirm, useEgressChange, useFlowEditor } from './ZonePanelActions'
import { useZoneUncovered } from './useZoneUncovered'
import { usePendingChanges } from './usePendingChanges'
import { useZoneEdits, type ExceptionCreated } from './useZoneEdits'
import { useGroupGuests, withUnreachable } from './useGroupGuests'
import { GroupGuestsUnread } from './GroupGuestsUnread'
import { targetPeers } from './targetModel'
import { EXCLUDE_FROM_RULES } from './zoneModel'
import { TrafficClustersContext } from './SelectionTraffic'

type Editing<T> = { item: T | null } | null

/** A cluster named by its ID, when the tab gives no lookup. */
const bareId = (id: string) => id

/** The section kept in this browser between visits. */
const SECTION_KEY = 'microseg.policySection'

/**
 * The Policy sub-tab, in four sections shown one at a time from a bar (each with its count and a dot when it holds an
 * unapplied change): the zones of the draft (one compact line each, members and flows side by side under the chevron),
 * the assignment rules, the groups, and the flows as one table grouped by destination zone, each zone and flow marked
 * with how it differs from the applied revision, each zone group with the traffic into it no flow covered over 24 hours
 * (one history read for the tab, no Proxmox call). The four stay mounted (their actions on the row of the sub-tabs and
 * their reads do not change with the section); the section is kept in this browser, a link (a drift, `?section=`) opens
 * its own, and the zones show while the draft has none (nothing else can be written before).
 * Every write carries the draft version; a VERSION_CONFLICT reloads the policy and keeps the dialog (and its input)
 * open. A zone state change starts a run, followed in the strip of the tab (it survives a switch of sub-tab).
 */
export default function PolicyPanel({ connectionId, policy, reloadPolicy, goToSubTab, startRun, onOpenPlan, onOpenPreflight, anchor, clusterIds, clusterName, policySection }: MicrosegSubTabProps) {
  const t = useTranslations('microsegPilot.policy')
  const inSlot = useContext(MicrosegActionsSlot) !== null
  const [stored, store] = useStoredChoice<PolicySection>(SECTION_KEY, POLICY_SECTIONS, 'zones')
  const [section, setSection] = useState<PolicySection>(() => policySection ?? stored)
  // A link (a drift asks for the Assignment rules) opens its section, when it arrives (state adjusted while rendering).
  const [linked, setLinked] = useState(policySection)
  if (policySection !== linked) {
    setLinked(policySection)
    if (policySection) setSection(policySection)
  }
  const shown: PolicySection = policy.zones.length === 0 ? 'zones' : section
  const choose = useCallback((next: PolicySection) => {
    setSection(next)
    store(next)
  }, [store])
  // One search for the four sections; each says how many of its items match (null without a search).
  const [search, setSearch] = useState('')
  const [matches, setMatches] = useState<Record<PolicySection, number | null>>({ zones: null, rules: null, groups: null, flows: null })
  const matchCount = useMemo(() => Object.fromEntries(POLICY_SECTIONS.map(s => [s, (count: number | null) => setMatches(prev => (prev[s] === count ? prev : { ...prev, [s]: count }))])) as Record<PolicySection, (count: number | null) => void>, [])
  // The flows citing a group, from its line: the Flows section, searched on its label.
  const showGroupFlows = useCallback((selection: MicrosegSelection) => {
    setSearch(selectionText(selection, selection.id))
    choose('flows')
  }, [choose])
  // The guests of every cluster sharing the policy (the connection alone until the group is known).
  const groupIds = clusterIds ?? [connectionId]
  const { guests, status: guestsStatus, errors: readErrors } = useGroupGuests(groupIds)
  const shared = groupIds.length > 1
  // The statuses the banner reads (the visible clusters of a shared policy), from its cache: no request of their own.
  const statusIds = useMemo(
    () => (shared ? groupIds.filter(id => shownClusterName(id, connectionId, clusterName) !== null) : []),
    [shared, groupIds, connectionId, clusterName],
  )
  const { byCluster: statuses } = useMergedClusters(statusIds, useCachedMicrosegStatus)
  const guestErrors = useMemo(() => (shared ? withUnreachable(readErrors, guests, statuses) : readErrors), [shared, readErrors, guests, statuses])

  const [zoneDialog, setZoneDialog] = useState<Editing<MicrosegZone>>(null)
  const [deleting, setDeleting] = useState<MicrosegZone | null>(null)
  // Every state change goes through a dialog: it is applied at once, with the whole draft (UA30).
  const [changing, setChanging] = useState<{ zone: MicrosegZone; state: ZoneState } | null>(null)
  const [assigning, setAssigning] = useState<MicrosegZone | null>(null)
  const removal = useDialogAction()
  const edits = useZoneEdits({ connectionId, policy, reloadPolicy, startRun, onOpenPlan, clusterName })
  const flowEditor = useFlowEditor(edits)
  const egressChange = useEgressChange(edits)
  const { diff } = usePendingChanges(connectionId, policy)
  const totals = { zones: policy.zones.length, rules: policy.assignments.length, groups: policy.selections.length, flows: policy.flows.length }
  const counts = Object.fromEntries(POLICY_SECTIONS.map(s => [s, matches[s] ?? totals[s]])) as Record<PolicySection, number>
  const changed = useMemo(() => changedSections(diff), [diff])
  // The members a rule placed say its number in the draft.
  const positions = useMemo(() => rulePositions(policy.assignments), [policy.assignments])
  // Each cluster of a shared policy logs the traffic of its own guests: the history of every one of them is summed.
  const trafficIds = useMemo(() => clustersToRead(connectionId, { anchor, clusterIds }), [connectionId, anchor, clusterIds])
  const uncovered = useZoneUncovered(connectionId, trafficIds)
  // The details of a zone card show the zone panel of the map: they write through the same edits.
  const peers = useMemo(() => targetPeers(guests), [guests])
  const memberCluster = shared ? clusterName ?? bareId : undefined
  // Some cluster's guests could not be read: each zone card and zone panel says its members are not all counted.
  const membersNote = useMemo(
    () => (guestsStatus === 'ready' && Object.keys(guestErrors).length > 0 ? <GroupGuestsUnread errors={guestErrors} clusterName={clusterName} counted /> : null),
    [guestsStatus, guestErrors, clusterName],
  )
  const work = useMemo(
    () => ({ connectionId, edits, version: policy.version, reloadPolicy, peers, clusterName: memberCluster, membersNote }),
    [connectionId, edits, policy.version, reloadPolicy, peers, memberCluster, membersNote],
  )

  const saveZone = (zone: MicrosegZone | null) => async (values: ZoneFormValues, onExceptionCreated: ExceptionCreated) => {
    await edits.saveZone(zone, values, onExceptionCreated)
    setZoneDialog(null)
  }

  const confirmDelete = async () => {
    if (!deleting) return
    const ok = await removal.run(() => edits.deleteZone(deleting))
    if (ok) setDeleting(null)
  }

  const onSetState = (zone: MicrosegZone, state: ZoneState) => {
    edits.clearMemberError()
    setChanging({ zone, state })
  }

  return (
    // The zone details read the traffic of every cluster of the policy, as the cards' uncovered counts do.
    <TrafficClustersContext.Provider value={trafficIds}>
    <SelectionsProvider selections={policy.selections}>
    <Box>
      {onOpenPreflight && (
        <SlotActions order={1}>
          {/* In place (no slot): its own right-aligned row above the sections. */}
          <Box sx={{ display: inSlot ? 'contents' : 'flex', justifyContent: 'flex-end', mb: inSlot ? 0 : 1 }}>
            <Button size='small' variant='outlined' startIcon={<i className='ri-heart-pulse-line' />} onClick={onOpenPreflight}>{t('preflightButton')}</Button>
          </Box>
        </SlotActions>
      )}
      {edits.memberError != null && <MicrosegErrorAlert error={edits.memberError} onClose={edits.clearMemberError} />}
      {guestsStatus === 'ready' && <GroupGuestsUnread errors={guestErrors} clusterName={clusterName} />}

      <PolicySectionBar value={shown} onChange={choose} counts={counts} changed={changed} search={search} onSearch={setSearch} />
      <Box hidden={shown !== 'zones'} data-policy-section='zones'>
      <RulePositionsContext.Provider value={positions}>
        <ZoneList
          connectionId={connectionId}
          clusterIds={groupIds}
          zones={policy.zones}
          flows={policy.flows}
          tagPrefix={policy.policy.tag_prefix}
          guests={guests}
          guestsStatus={guestsStatus}
          membersNote={membersNote}
          pendingMembers={policy.pending_members}
          diff={diff}
          readyAfterHours={edits.readyAfterHours}
          work={work}
          uncovered={uncovered.failed ? 'failed' : uncovered.series}
          onAdd={() => setZoneDialog({ item: null })}
          onEdit={zone => setZoneDialog({ item: zone })}
          onDelete={zone => { removal.reset(); setDeleting(zone) }}
          onAddFlow={zone => flowEditor.create({ dst_zone_id: zone.id })}
          onOpenDrifts={zone => goToSubTab('drifts', { zoneId: zone.id })}
          onEditFlow={flowEditor.edit}
          onDeleteFlow={flowEditor.remove}
          onSetState={onSetState}
          onSetEgress={(zone, action) => { edits.clearMemberError(); egressChange.ask(zone, action) }}
          onAssign={setAssigning}
          onRemoveMember={(ref, cluster, exclude) => edits.changeMember(ref, exclude ? EXCLUDE_FROM_RULES : '', cluster)}
          removeBusy={edits.memberBusy}
          search={search}
          onMatchCount={matchCount.zones}
        />
      </RulePositionsContext.Provider>
      </Box>
      <Box hidden={shown !== 'rules'} data-policy-section='rules'>
        <AssignmentRulesSection connectionId={connectionId} policy={policy} reloadPolicy={reloadPolicy} clusterIds={groupIds} clusterName={clusterName} search={search} onMatchCount={matchCount.rules} />
      </Box>
      <Box hidden={shown !== 'groups'} data-policy-section='groups'>
        <SelectionsSection connectionId={connectionId} policy={policy} reloadPolicy={reloadPolicy} clusterIds={groupIds} clusterName={clusterName} onShowFlows={showGroupFlows} search={search} onMatchCount={matchCount.groups} />
      </Box>
      <Box hidden={shown !== 'flows'} data-policy-section='flows'>
      <FlowTable
        flows={policy.flows}
        filter={search}
        onMatchCount={matchCount.flows}
        zones={policy.zones}
        diff={diff}
        uncovered={uncovered.byZone}
        onOpenObservation={zoneId => goToSubTab('observation', { zoneId })}
        onAdd={dst => flowEditor.create(dst ? { dst_zone_id: dst } : {})}
        onEdit={flowEditor.edit}
        onDelete={flowEditor.remove}
      />
      </Box>

      {zoneDialog && <ZoneDialog zone={zoneDialog.item} connectionId={connectionId} readyAfterHours={edits.readyAfterHours} onSave={saveZone(zoneDialog.item)} flows={edits.flows} policy={edits.policy} clusterName={clusterName} onClose={() => setZoneDialog(null)} gate={zoneGateOf(edits, () => setZoneDialog(null))} />}
      {flowEditor.dialogs}
      {assigning && (
        <AssignGuestsDialog
          open
          connectionId={connectionId}
          clusterIds={groupIds}
          clusterName={clusterName}
          zone={assigning}
          policy={policy}
          reloadPolicy={reloadPolicy}
          onClose={() => setAssigning(null)}
        />
      )}
      {changing && <ZoneStateConfirm zone={changing.zone} state={changing.state} edits={edits} onClose={() => setChanging(null)} />}
      {egressChange.dialog}
      <MicrosegConfirmDialog
        open={deleting !== null}
        title={deleting ? t('delete.zoneTitle', { name: deleting.name }) : ''}
        body={deleting ? zoneDeleteBody(t, deleting.id, policy.exceptions, policy.assignments) : ''}
        confirmLabel={t('delete.confirm')}
        color='error'
        busy={removal.busy}
        error={removal.error}
        onConfirm={confirmDelete}
        onCancel={() => setDeleting(null)}
      />
    </Box>
    </SelectionsProvider>
    </TrafficClustersContext.Provider>
  )
}
