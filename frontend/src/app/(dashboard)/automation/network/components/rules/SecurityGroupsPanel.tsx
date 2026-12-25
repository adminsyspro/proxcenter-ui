'use client'

import { paletteAlpha } from '../paletteAlpha'
import { Fragment, useState, useMemo } from 'react'
import { useTranslations } from 'next-intl'

import {
  Alert, Box, Button, Chip, Dialog, DialogTitle, DialogContent, DialogActions,
  IconButton, Paper, Stack, Table, TableBody, TableCell,
  TableContainer, TableRow, TextField, Tooltip, Typography,
  useTheme, alpha
} from '@mui/material'

import * as firewallAPI from '@/lib/api/firewall'
import { isRuleEnabled } from './shared/isRuleEnabled'
import { ruleToFormData } from './shared/ruleToFormData'
import { VMFirewallInfo } from '@/hooks/useVMFirewallRules'
import type { GroupUsage } from '@/hooks/useGroupUsage'
import { useToast } from '@/contexts/ToastContext'
import { PolicySection } from '../../types'
import FirewallLoadAlert from '../FirewallLoadAlert'
import RuleFormDialog, { RuleFormData } from './RuleFormDialog'
import RulesTableHead from './shared/RulesTableHead'
import SecurityGroupMembersDialog from './shared/SecurityGroupMembersDialog'
import FirewallLogDialog from '@/components/firewall/FirewallLogDialog'
import { useLastRevisionSnapshot } from '@/lib/microseg/useLastRevision'
import { useMicrosegPolicy } from '@/lib/microseg/useMicroseg'
import { useZoneGuests } from '../microseg/useZoneGuests'
import { useMembership } from '../microseg/useMembership'
import { ZONE_GROUP_PREFIX, groupMembers, orphanGroups } from './shared/groupMembership'
import DeleteSecurityGroupDialog from './shared/DeleteSecurityGroupDialog'
import { detachGroup } from './shared/groupDetach'
import GuestOnNodeLine from './shared/GuestOnNodeLine'
import { objectColour, objectDotSx } from '../microseg/objectColour'
import { RuleActionCell, RuleLogCommentCells, RuleRowActionsCell, RuleRowLeadingCells, RuleTrafficCells } from './shared/RuleTableCells'
import { WriteTip, useMicrosegWrite } from '../microseg/microsegAccess'
import MicrosegConfirmDialog from '../microseg/MicrosegConfirmDialog'

// ── Props ──

interface SecurityGroupsPanelProps {
  securityGroups: firewallAPI.SecurityGroup[]
  vmFirewallData: VMFirewallInfo[]
  loadingVMRules: boolean
  /** Guests the firewall scan left out, so the membership count can say it is partial. */
  guestsNotScanned: number
  clusterRules: firewallAPI.FirewallRule[]
  hostRulesByNode: Record<string, firewallAPI.FirewallRule[]>
  selectedConnection: string
  totalRules: number
  aliases: firewallAPI.Alias[]
  ipsets: firewallAPI.IPSet[]
  /** What failed on the last load of the firewall data, null when it all loaded. */
  loadError?: string | null
  reload: () => void
  /** Reads one guest's rules (the members dialog asks it before detaching a guest whose rules were not read). */
  loadGuestRules: (vm: VMFirewallInfo) => Promise<firewallAPI.FirewallRule[]>
  reloadVMFirewallRules: (vm: VMFirewallInfo) => Promise<void>
  /** Which guests carry which group, as the server read their rules; null until read or when the read failed. */
  groupUsage: GroupUsage | null
  groupUsageLoading: boolean
  reloadGroupUsage: (force?: boolean) => Promise<void>
  /** Reads the rules of every guest again: asked before a group is deleted. */
  checkGroupUsage: () => Promise<GroupUsage>
  /** The PVE status of each node (online, offline), for the dot of a node named in a dialog. */
  nodeStatus?: Record<string, string>
}

/**
 * A security group can also be referenced outside guests: by a cluster rule or
 * by a node's own rules. Both are supported elsewhere in this UI, and a group
 * used that way used to read "0 VMs", which reads as "unused" and invites
 * deleting a group that is in fact enforcing traffic.
 */
function computeScopeRefs(
  sgName: string,
  clusterRules: firewallAPI.FirewallRule[],
  hostRulesByNode: Record<string, firewallAPI.FirewallRule[]>
): { cluster: boolean; nodes: string[] } {
  const referencesGroup = (rules: firewallAPI.FirewallRule[] | undefined) =>
    (rules || []).some(r => r.type === 'group' && r.action === sgName)

  return {
    cluster: referencesGroup(clusterRules),
    nodes: Object.entries(hostRulesByNode || {})
      .filter(([, rules]) => referencesGroup(rules))
      .map(([node]) => node)
      .sort((a, b) => a.localeCompare(b)),
  }
}

// ── Main Component ──

export default function SecurityGroupsPanel({
  securityGroups, vmFirewallData, loadingVMRules, guestsNotScanned, clusterRules, hostRulesByNode,
  selectedConnection, totalRules, aliases, ipsets, loadError, reload, loadGuestRules, reloadVMFirewallRules,
  groupUsage, groupUsageLoading, reloadGroupUsage, checkGroupUsage, nodeStatus
}: SecurityGroupsPanelProps) {
  const theme = useTheme()
  const t = useTranslations()
  const { showToast } = useToast()
  // A read-only user (no node.manage on the connection) sees every write control disabled, with the reason.
  const { canWrite } = useMicrosegWrite()
  const writable = canWrite && !!selectedConnection

  // Membership: Proxmox keeps no member list, so the server reads the guests' rules once for every viewer
  // (groupUsage). The zone groups of the deployed micro-segmentation revision also have their members from the zone
  // tags, known before any rule is read.
  const { data: microsegPolicy, loading: policyLoading } = useMicrosegPolicy(selectedConnection || null)
  const { revision: deployed, loading: revisionLoading } = useLastRevisionSnapshot(selectedConnection || null, microsegPolicy?.last_revision?.id)
  const deployedSnapshot = deployed?.snapshot ?? null
  // The members of a zone group come from the deployed revision: until it is read, its count is not known yet (a
  // "0 VMs" shown meanwhile reads as an unused group).
  // The zone tags as the zone map reads them (one guest list read, read again after every run), only once a
  // revision is deployed: the two screens then count the same members.
  const zoneGuests = useZoneGuests(microsegPolicy?.last_revision && selectedConnection ? selectedConnection : null)
  const zoneTags = useMemo(
    () => (zoneGuests.status === 'ready' ? new Map(zoneGuests.guests.map(g => [`${g.type}/${g.vmid}`, g.tags])) : null),
    [zoneGuests.status, zoneGuests.guests],
  )
  const membership = useMembership(microsegPolicy?.last_revision && selectedConnection ? [selectedConnection] : [])
  const placement = useMemo(() => ({ membership, connectionId: selectedConnection || '' }), [membership, selectedConnection])
  const deploymentPending = !!policyLoading || (!!microsegPolicy?.last_revision && zoneGuests.status === 'loading') || (!!microsegPolicy?.last_revision && !!revisionLoading)
  const membersPending = (group: string) => loadingVMRules || groupUsageLoading || (deploymentPending && group.startsWith(ZONE_GROUP_PREFIX))

  // ── State ──
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')

  // Rule CRUD
  const [ruleDialogOpen, setRuleDialogOpen] = useState(false)
  const [ruleDialogIsNew, setRuleDialogIsNew] = useState(true)
  const [ruleDialogScope, setRuleDialogScope] = useState<{ type: 'cluster' | 'security-group'; name?: string }>({ type: 'security-group' })
  const [ruleDialogEditPos, setRuleDialogEditPos] = useState<number | null>(null)
  const [ruleForm, setRuleForm] = useState<RuleFormData>({ type: 'in', action: 'ACCEPT', enable: 1, proto: '', dport: '', sport: '', source: '', dest: '', macro: '', iface: '', log: 'nolog', comment: '' })

  // SG create dialog
  const [groupDialogOpen, setGroupDialogOpen] = useState(false)
  const [newGroup, setNewGroup] = useState({ group: '', comment: '' })

  // Delete confirm
  const [deleteConfirm, setDeleteConfirm] = useState<{ groupName: string; pos: number } | null>(null)
  // The group whose deletion is asked (themed dialog, never a native confirm), and that deletion while it runs
  const [groupToDelete, setGroupToDelete] = useState<string | null>(null)
  // Removing the rules that still name a deleted group: asked, then running
  const [orphansAsked, setOrphansAsked] = useState(false)
  const [removingOrphans, setRemovingOrphans] = useState(false)
  const [orphansError, setOrphansError] = useState<string | null>(null)

  // Members (which guests this group is attached to)
  const [membersOf, setMembersOf] = useState<string | null>(null)

  // Firewall log of one group, read from every node (its hits log with VMID 0)
  const [logsOf, setLogsOf] = useState<string | null>(null)
  // ...or of one of its rules
  const [ruleLogs, setRuleLogs] = useState<{ group: string; pos: number } | null>(null)
  const guestsByVmid = useMemo(
    () => Object.fromEntries(vmFirewallData.map(v => [v.vmid, { name: v.name, type: v.type, status: v.status }])),
    [vmFirewallData]
  )

  const guestStatusByKey = useMemo(
    () => Object.fromEntries(vmFirewallData.map(v => [`${v.type}/${v.vmid}`, v.status])),
    [vmFirewallData]
  )

  const membersLabel = (section: PolicySection) => {
    if (membersPending(section.id)) return '…'
    // Not every guest could be read: "N+" with some seen, and with none the count is not given at all ("0 VMs"
    // would read as an unused group, which invites deleting one that guests carry).
    if (section.appliedToKnown === false) {
      return section.appliedTo.length > 0
        ? t('networkPage.rulesOnDemand.membersUnknownCount', { count: section.appliedTo.length })
        : t('networkPage.groupUsage.notCounted')
    }
    return t('networkPage.vmCount', { count: section.appliedTo.length })
  }

  // Drag & drop
  const [dragState, setDragState] = useState<{ sectionId: string; draggedPos: number | null; dragOverPos: number | null }>({ sectionId: '', draggedPos: null, dragOverPos: null })

  // ── Build SG sections ──
  const sections: PolicySection[] = useMemo(() => {
    return securityGroups.map(sg => {
      const rules = sg.rules || []
      const membership = groupMembers(sg.group, vmFirewallData, deployedSnapshot, groupUsage, zoneTags, placement)
      return {
        id: sg.group,
        type: 'security-group' as const,
        name: sg.group,
        comment: sg.comment,
        rules,
        appliedTo: membership.members.map(vm => ({ vmid: vm.vmid, name: vm.name, node: vm.node })),
        appliedToKnown: membership.known,
        ruleCount: rules.length,
        activeRuleCount: rules.filter(isRuleEnabled).length,
      }
    })
  }, [securityGroups, vmFirewallData, deployedSnapshot, groupUsage, zoneTags, placement])

  // ── Filter by search ──
  const filteredSections = useMemo(() => {
    if (!search.trim()) return sections
    const q = search.toLowerCase()
    return sections.filter(s =>
      s.name.toLowerCase().includes(q) ||
      s.comment?.toLowerCase().includes(q) ||
      s.rules.some(r => r.comment?.toLowerCase().includes(q) || r.source?.toLowerCase().includes(q) || r.dest?.toLowerCase().includes(q))
    )
  }, [sections, search])

  // ── Section expand/collapse ──
  const toggleSection = (id: string) => {
    setExpandedSections(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const expandAll = () => setExpandedSections(new Set(filteredSections.map(s => s.id)))
  const collapseAll = () => setExpandedSections(new Set())

  // ── Open rule dialog ──
  const openAddRule = (sgName: string) => {
    setRuleDialogScope({ type: 'security-group', name: sgName })
    setRuleDialogIsNew(true)
    setRuleDialogEditPos(null)
    setRuleForm({ type: 'in', action: 'ACCEPT', enable: 1, proto: '', dport: '', sport: '', source: '', dest: '', macro: '', iface: '', log: 'nolog', comment: '' })
    setRuleDialogOpen(true)
  }

  const openEditRule = (sgName: string, rule: firewallAPI.FirewallRule) => {
    setRuleDialogScope({ type: 'security-group', name: sgName })
    setRuleDialogIsNew(false)
    setRuleDialogEditPos(rule.pos)
    setRuleForm(ruleToFormData(rule))
    setRuleDialogOpen(true)
  }

  // ── Rule CRUD handlers ──
  const handleRuleSubmit = async () => {
    if (!selectedConnection) return
    const sgName = ruleDialogScope.name!
    try {
      if (ruleDialogIsNew) {
        await firewallAPI.addSecurityGroupRule(selectedConnection, sgName, ruleForm)
      } else if (ruleDialogEditPos !== null) {
        await firewallAPI.updateSecurityGroupRule(selectedConnection, sgName, ruleDialogEditPos, ruleForm)
      }
      showToast(ruleDialogIsNew ? t('network.ruleAdded') : t('network.ruleUpdated'), 'success')
      setRuleDialogOpen(false)
      reload()
    } catch (err: any) {
      showToast(err.message || t('networkPage.error'), 'error')
    }
  }

  // ── Toggle enable ──
  const handleToggleEnable = async (section: PolicySection, rule: firewallAPI.FirewallRule) => {
    if (!selectedConnection) return
    const newEnable = isRuleEnabled(rule) ? 0 : 1
    try {
      await firewallAPI.updateSecurityGroupRule(selectedConnection, section.id, rule.pos, { ...rule, enable: newEnable })
      showToast(newEnable === 1 ? t('network.ruleEnabled') : t('network.ruleDisabled'), 'success')
      reload()
    } catch (err: any) {
      showToast(err.message || t('networkPage.error'), 'error')
    }
  }

  // ── Delete rule ──
  const handleDeleteRule = async () => {
    if (!deleteConfirm || !selectedConnection) return
    try {
      await firewallAPI.deleteSecurityGroupRule(selectedConnection, deleteConfirm.groupName, deleteConfirm.pos)
      showToast(t('network.ruleDeleted'), 'success')
      setDeleteConfirm(null)
      reload()
    } catch (err: any) {
      showToast(err.message || t('networkPage.error'), 'error')
    }
  }

  // ── Delete SG ──
  const nodeNames = useMemo(() => Object.keys(nodeStatus ?? {}), [nodeStatus])
  const handleDeleteGroup = (name: string) => setGroupToDelete(name)
  const groupDeleted = (detached: Array<{ type: string; vmid: string }>) => {
    showToast(t('networkPage.securityGroupDeleted'), 'success')
    setGroupToDelete(null)
    refreshGuests(detached)
    reload()
    void reloadGroupUsage()
  }

  /** The guests of the page whose rules ProxCenter just changed: read again, so their rows and the counts follow. */
  const refreshGuests = (touched: Array<{ type: string; vmid: string | number }>) => {
    const keys = new Set(touched.map(g => `${g.type}/${g.vmid}`))
    vmFirewallData.filter(v => keys.has(`${v.type}/${v.vmid}`)).forEach(v => { void reloadVMFirewallRules(v) })
  }

  // ── Rules naming a group that no longer exists ──
  const orphans = useMemo(() => orphanGroups(groupUsage, securityGroups.map(g => g.group)), [groupUsage, securityGroups])
  const orphansTitle = orphans
    .map(o => {
      const carriers = (groupUsage?.groups[o.group] ?? []).map(m => `${m.name} (${m.vmid})`).join(', ')

      return `${o.group}: ${carriers}`
    })
    .join(' · ')
  const orphanGuests = useMemo(() => {
    const byKey = new Map<string, { type: string; vmid: string; node: string; name: string }>()
    for (const o of orphans) for (const m of groupUsage?.groups[o.group] ?? []) byKey.set(`${m.type}/${m.vmid}`, m)

    return [...byKey.values()]
  }, [orphans, groupUsage])
  const removeOrphans = async () => {
    setRemovingOrphans(true)
    setOrphansError(null)
    const touched: Array<{ type: string; vmid: string }> = []
    try {
      for (const o of orphans) {
        for (const member of groupUsage?.groups[o.group] ?? []) {
          await detachGroup(selectedConnection, member, o.group)
          touched.push(member)
        }
      }
      showToast(t('networkPage.groupUsage.orphansRemoved', { count: orphanGuests.length }), 'success')
      setOrphansAsked(false)
    } catch (err: any) {
      setOrphansError(err?.message || t('networkPage.error'))
    } finally {
      setRemovingOrphans(false)
      refreshGuests(touched)
      void reloadGroupUsage()
    }
  }

  // ── Create SG ──
  const handleCreateGroup = async () => {
    try {
      await firewallAPI.createSecurityGroup(selectedConnection, newGroup)
      showToast(t('networkPage.securityGroupCreated'), 'success')
      setGroupDialogOpen(false)
      setNewGroup({ group: '', comment: '' })
      reload()
    } catch (err: any) {
      showToast(err.message || t('networkPage.error'), 'error')
    }
  }

  // ── Drag & drop ──
  const handleDragStart = (e: React.DragEvent, sectionId: string, pos: number) => {
    setDragState({ sectionId, draggedPos: pos, dragOverPos: null })
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', pos.toString())
    // React nulls the event's currentTarget as soon as the handler returns,
    // so the row must be captured before the opacity change is deferred.
    const draggedRow = e.currentTarget as HTMLElement

    setTimeout(() => { draggedRow.style.opacity = '0.5' }, 0)
  }
  const handleDragEnd = (e: React.DragEvent) => {
    (e.currentTarget as HTMLElement).style.opacity = '1'
    setDragState({ sectionId: '', draggedPos: null, dragOverPos: null })
  }
  const handleDragOver = (e: React.DragEvent, sectionId: string, pos: number) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (dragState.sectionId === sectionId && dragState.draggedPos !== null && dragState.draggedPos !== pos) {
      setDragState(prev => ({ ...prev, dragOverPos: pos }))
    }
  }
  const handleDragLeave = () => setDragState(prev => ({ ...prev, dragOverPos: null }))
  const handleDrop = async (e: React.DragEvent, section: PolicySection, toPos: number) => {
    e.preventDefault()
    const fromPos = dragState.draggedPos
    setDragState({ sectionId: '', draggedPos: null, dragOverPos: null })
    if (fromPos === null || fromPos === toPos || dragState.sectionId !== section.id) return
    try {
      await firewallAPI.updateSecurityGroupRule(selectedConnection, section.id, fromPos, { moveto: toPos })
      showToast(t('network.ruleMoved'), 'success')
      reload()
    } catch (err: any) {
      showToast(err.message || t('networkPage.moveError'), 'error')
    }
  }

  // ── Section row color ──
  const sectionRowBg = alpha(theme.palette.primary.main, 0.1)
  const sectionRowHoverBg = alpha(theme.palette.primary.main, 0.16)

  // ── Render a rule row ──
  const renderRuleRow = (section: PolicySection, rule: firewallAPI.FirewallRule, idx: number) => {
    const isDragging = dragState.sectionId === section.id && dragState.draggedPos === rule.pos
    const isDragOver = dragState.sectionId === section.id && dragState.dragOverPos === rule.pos

    return (
      <TableRow
        key={`${section.id}-rule-${idx}`}
        hover draggable={canWrite}
        onDragStart={e => handleDragStart(e, section.id, rule.pos)}
        onDragEnd={handleDragEnd}
        onDragOver={e => handleDragOver(e, section.id, rule.pos)}
        onDragLeave={handleDragLeave}
        onDrop={e => handleDrop(e, section, rule.pos)}
        sx={{
          cursor: canWrite ? 'grab' : 'default', opacity: isDragging ? 0.5 : 1,
          borderTop: isDragOver ? `2px solid ${theme.palette.primary.main}` : undefined,
          '&:active': { cursor: 'grabbing' }
        }}
      >
        {/* A security group cannot itself hold a group rule (PVE forbids
            nesting), so `isGroupRule` stays off here: no purple chips, no
            dashed-out source/destination. */}
        <RuleRowLeadingCells
          rule={rule}
          enabled={isRuleEnabled(rule)}
          onToggleEnable={() => handleToggleEnable(section, rule)}
        />
        <RuleTrafficCells rule={rule} />
        {/* No "Applied to" cell per rule: membership belongs to the group, not
            to one of its rules, and repeating the same count on every row said
            nothing. It lives on the group header, next to the members action. */}
        <RuleActionCell rule={rule} />
        <RuleLogCommentCells rule={rule} />
        <RuleRowActionsCell
          onEdit={() => openEditRule(section.id, rule)}
          onDelete={() => setDeleteConfirm({ groupName: section.id, pos: rule.pos })}
          logs={{ rule, onOpen: () => setRuleLogs({ group: section.id, pos: rule.pos }) }}
        />
      </TableRow>
    )
  }

  // ── Render SG section row ──
  const renderSectionRow = (section: PolicySection) => {
    const isExpanded = expandedSections.has(section.id)

    return (
      <TableRow
        key={`section-${section.id}`}
        sx={{
          bgcolor: sectionRowBg,
          '&:hover': { bgcolor: sectionRowHoverBg },
          cursor: 'pointer',
          '& td': { borderBottom: `1px solid ${paletteAlpha(theme, 'divider', 0.15)}` }
        }}
        onClick={() => toggleSection(section.id)}
      >
        <TableCell
          colSpan={11}
          data-testid={`sg-header-${section.id}`}
          sx={{ py: 1, px: 2, borderLeft: `4px solid ${objectColour(section.id, microsegPolicy?.zones)}` }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
              <i
                className={isExpanded ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'}
                style={{ fontSize: 20, color: theme.palette.text.secondary, flexShrink: 0 }}
              />
              <Box component="span" data-testid={`sg-dot-${section.id}`} sx={objectDotSx(objectColour(section.id, microsegPolicy?.zones))} />
              <span style={{ fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap' }}>{section.name}</span>
              {section.comment && (
                <Typography variant="caption" sx={{ color: 'text.secondary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  · {section.comment}
                </Typography>
              )}
              <Chip
                label={t('firewall.rulesCount', { count: section.ruleCount })}
                size="small"
                sx={{ height: 20, fontSize: 10, ml: 0.5 }}
              />
              <Tooltip
                title={membersPending(section.id)
                  ? t('networkPage.loading')
                  : [
                    section.appliedToKnown === false ? t('networkPage.rulesOnDemand.membersUnknown') : '',
                    section.appliedTo.length > 0
                      ? section.appliedTo.map(v => `${v.name} (${v.vmid})`).join(', ')
                      : (section.appliedToKnown === false ? '' : t('networkPage.noVmsReferencing')),
                    guestsNotScanned > 0 ? t('firewall.membersPartial', { count: guestsNotScanned }) : '',
                  ].filter(Boolean).join(' · ')
                }
              >
                <Chip
                  icon={<i className="ri-computer-line" style={{ fontSize: 12 }} />}
                  label={membersLabel(section)}
                  data-testid={`sg-members-${section.id}`}
                  size="small"
                  variant="outlined"
                  onClick={() => setMembersOf(section.id)}
                  sx={{ height: 20, fontSize: 10 }}
                />
              </Tooltip>
              {/* A group can also be attached at cluster or node scope; without
                  this the chip above would read "0 VMs" on a group that is very
                  much in use. */}
              {(() => {
                const scope = computeScopeRefs(section.id, clusterRules, hostRulesByNode)

                if (!scope.cluster && scope.nodes.length === 0) return null

                const parts = [
                  scope.cluster ? t('firewall.membersScopeCluster') : '',
                  scope.nodes.length > 0 ? t('firewall.membersScopeNodes', { nodes: scope.nodes.join(', ') }) : '',
                ].filter(Boolean)

                return (
                  <Tooltip title={parts.join(' · ')}>
                    <Chip
                      icon={<i className="ri-server-line" style={{ fontSize: 12 }} />}
                      label={scope.cluster ? t('firewall.cluster') : scope.nodes.length}
                      size="small"
                      variant="outlined"
                      color="primary"
                      sx={{ height: 20, fontSize: 10, cursor: 'help' }}
                    />
                  </Tooltip>
                )
              })()}
            </Box>

            <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center', flexShrink: 0 }} onClick={e => e.stopPropagation()}>
              <Tooltip title={t('firewall.membersTitle', { group: section.name })}>
                <IconButton size="small" onClick={() => setMembersOf(section.id)}>
                  <i className="ri-links-line" style={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
              <Tooltip title={t('networkPage.firewallLogs')}>
                <IconButton size="small" onClick={() => setLogsOf(section.id)}>
                  <i className="ri-terminal-box-line" style={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
              <WriteTip title={t('networkPage.addRule')}>
                <IconButton size="small" aria-label={t('networkPage.addRule')} disabled={!writable} onClick={() => openAddRule(section.id)}>
                  <i className="ri-add-line" style={{ fontSize: 16 }} />
                </IconButton>
              </WriteTip>
              <WriteTip title={t('networkPage.delete')}>
                <IconButton size="small" aria-label={t('networkPage.delete')} color="error" disabled={!writable} onClick={() => handleDeleteGroup(section.id)}>
                  <i className="ri-delete-bin-line" style={{ fontSize: 14 }} />
                </IconButton>
              </WriteTip>
            </Box>
          </Box>
        </TableCell>
      </TableRow>
    )
  }

  // ── Render rule rows for a SG section ──
  const renderSGRuleRows = (section: PolicySection) => {
    if (!expandedSections.has(section.id)) return null

    if (section.rules.length === 0) {
      return (
        <TableRow key={`empty-${section.id}`}>
          <TableCell colSpan={11} sx={{ py: 3, textAlign: 'center', color: 'text.secondary' }}>
            <Typography variant="body2">{t('networkPage.noRules')}</Typography>
            <WriteTip>
              <Button size="small" sx={{ mt: 1 }} disabled={!writable} onClick={() => openAddRule(section.id)}>
                {t('networkPage.addRule')}
              </Button>
            </WriteTip>
          </TableCell>
        </TableRow>
      )
    }

    return section.rules.map((rule, idx) => renderRuleRow(section, rule, idx))
  }

  return (
    <Box sx={{ p: 3 }}>
      <FirewallLoadAlert error={loadError} onRetry={reload} />
      {orphans.length > 0 && (
        <Alert
          severity='warning'
          data-testid='sg-orphans'
          sx={{ mb: 2, py: 0.25, '& .MuiAlert-message': { minWidth: 0, overflow: 'hidden', flex: '1 1 0' } }}
          action={(
            <WriteTip>
              <Button color='inherit' size='small' disabled={!writable} onClick={() => { setOrphansError(null); setOrphansAsked(true) }} sx={{ whiteSpace: 'nowrap' }}>
                {t('networkPage.groupUsage.orphansRemove')}
              </Button>
            </WriteTip>
          )}
        >
          <Tooltip title={orphansTitle}>
            <Typography variant='body2' noWrap>
              {t('networkPage.groupUsage.orphans', { count: orphanGuests.length, groups: orphans.map(o => o.group).join(', ') })}
            </Typography>
          </Tooltip>
        </Alert>
      )}

      {/* Toolbar */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2, flexWrap: 'wrap', gap: 2 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <TextField
            size="small" placeholder={t('networkPage.searchPolicies')} value={search}
            onChange={e => setSearch(e.target.value)}
            slotProps={{ input: {
              startAdornment: <i className="ri-search-line" style={{ marginRight: 6, fontSize: 16, color: theme.palette.text.disabled }} />,
              sx: { fontSize: 13 }
            } }}
            sx={{ width: 240 }}
          />
          <Button size="small" variant="outlined" onClick={expandAll}>{t('common.expandAll')}</Button>
          <Button size="small" variant="outlined" onClick={collapseAll}>{t('common.collapseAll')}</Button>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <WriteTip>
            <Button size="small" variant="contained" startIcon={<i className="ri-add-line" />} onClick={() => setGroupDialogOpen(true)} disabled={!writable}>
              {t('networkPage.newPolicy')}
            </Button>
          </WriteTip>
          <Button size="small" variant="outlined" startIcon={<i className="ri-refresh-line" />} onClick={() => { reload(); void reloadGroupUsage(true) }}>
            {t('networkPage.refresh')}
          </Button>
        </Box>
      </Box>

      {/* SG flat table */}
      {filteredSections.length > 0 ? (
        <TableContainer component={Paper} sx={{ border: `1px solid ${paletteAlpha(theme, 'divider', 0.1)}` }}>
          <Table size="small">
            <RulesTableHead withLogs />
            <TableBody>
              {filteredSections.map(section => (
                <Fragment key={section.id}>{renderSectionRow(section)}{renderSGRuleRows(section)}</Fragment>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      ) : (
        <Paper sx={{ p: 4, textAlign: 'center', border: `1px dashed ${paletteAlpha(theme, 'divider', 0.3)}` }}>
          <i className="ri-shield-line" style={{ fontSize: 48, opacity: 0.3 }} />
          <Typography variant="body1" sx={{ mt: 2, color: 'text.secondary' }}>{t('networkPage.noSecurityGroup')}</Typography>
          <WriteTip>
            <Button sx={{ mt: 2 }} disabled={!writable} onClick={() => setGroupDialogOpen(true)}>{t('networkPage.createGroup')}</Button>
          </WriteTip>
        </Paper>
      )}

      {/* ══ DIALOGS ══ */}

      {/* Rule form dialog */}
      <RuleFormDialog
        open={ruleDialogOpen}
        onClose={() => setRuleDialogOpen(false)}
        onSubmit={handleRuleSubmit}
        isNew={ruleDialogIsNew}
        scope={ruleDialogScope}
        rule={ruleForm}
        onRuleChange={setRuleForm}
        securityGroups={securityGroups}
        aliases={aliases}
        ipsets={ipsets}
      />

      {/* Members: which guests carry a rule referencing this group */}
      {membersOf && (
        <SecurityGroupMembersDialog
          open
          groupName={membersOf}
          connectionId={selectedConnection}
          guests={vmFirewallData}
          membership={groupMembers(membersOf, vmFirewallData, deployedSnapshot, groupUsage, zoneTags, placement)}
          loadGuestRules={loadGuestRules}
          guestsNotScanned={guestsNotScanned}
          onClose={() => setMembersOf(null)}
          onChanged={touched => { touched.forEach(guest => { void reloadVMFirewallRules(guest) }) }}
        />
      )}

      {logsOf && (
        <FirewallLogDialog
          open
          onClose={() => setLogsOf(null)}
          connectionId={selectedConnection}
          scope={{ kind: 'group', group: logsOf }}
          subject={logsOf}
          guests={guestsByVmid}
        />
      )}

      {ruleLogs && (
        <FirewallLogDialog
          open
          onClose={() => setRuleLogs(null)}
          connectionId={selectedConnection}
          scope={{ kind: 'group', group: ruleLogs.group }}
          subject={t('firewallLog.ruleSubject', { name: ruleLogs.group, pos: ruleLogs.pos })}
          guests={guestsByVmid}
          ruleFilter={{ kind: 'groupRule', group: ruleLogs.group, pos: ruleLogs.pos }}
        />
      )}

      {/* Create Security Group */}
      <Dialog open={groupDialogOpen} onClose={() => setGroupDialogOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>{t('networkPage.createSgTitle')}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 2 }}>
            <TextField label={t('common.name')} value={newGroup.group} onChange={e => setNewGroup({ ...newGroup, group: e.target.value })} placeholder="sg-web" fullWidth size="small" />
            <TextField label={t('common.description')} value={newGroup.comment} onChange={e => setNewGroup({ ...newGroup, comment: e.target.value })} fullWidth size="small" />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setGroupDialogOpen(false)}>{t('common.cancel')}</Button>
          <Button variant="contained" onClick={handleCreateGroup} disabled={!newGroup.group}>{t('networkPage.createButton')}</Button>
        </DialogActions>
      </Dialog>

      {/* Delete Security Group: the guests carrying it are read first, and detached with it */}
      {groupToDelete && (
        <DeleteSecurityGroupDialog
          key={groupToDelete}
          groupName={groupToDelete}
          connectionId={selectedConnection}
          rules={securityGroups.find(g => g.group === groupToDelete)?.rules ?? []}
          scope={computeScopeRefs(groupToDelete, clusterRules, hostRulesByNode)}
          nodes={nodeNames}
          check={checkGroupUsage}
          guestStatus={guestStatusByKey}
          nodeStatus={nodeStatus}
          onClose={() => setGroupToDelete(null)}
          onDeleted={groupDeleted}
        />
      )}

      {/* Rules naming a deleted group: removed from the guests that still carry one */}
      <MicrosegConfirmDialog
        open={orphansAsked}
        title={t('networkPage.groupUsage.orphansConfirmTitle')}
        body={t('networkPage.groupUsage.orphansConfirmBody')}
        infoLines={orphans.flatMap(o => (groupUsage?.groups[o.group] ?? []).map(m => ({
          icon: '',
          text: `${m.type}/${m.vmid}/${o.group}`,
          content: <GuestOnNodeLine guest={m} guestStatus={guestStatusByKey[`${m.type}/${m.vmid}`]} nodeStatus={nodeStatus?.[m.node]} extra={o.group} />,
        }))).slice(0, 8)}
        confirmLabel={t('networkPage.groupUsage.orphansRemove')}
        color='warning'
        busy={removingOrphans}
        error={orphansError}
        onConfirm={() => { void removeOrphans() }}
        onCancel={() => setOrphansAsked(false)}
      />

      {/* Delete Rule Confirmation */}
      <Dialog open={!!deleteConfirm} onClose={() => setDeleteConfirm(null)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ pb: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className="ri-error-warning-line" style={{ fontSize: 20, color: '#ef4444' }} />
            {t('networkPage.deleteRuleConfirm')}
          </Box>
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {t('networkPage.deleteClusterRuleWarning', { pos: deleteConfirm?.pos ?? '' })}
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeleteConfirm(null)}>{t('common.cancel')}</Button>
          <Button variant="contained" color="error" onClick={handleDeleteRule} startIcon={<i className="ri-delete-bin-line" />}>
            {t('common.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
