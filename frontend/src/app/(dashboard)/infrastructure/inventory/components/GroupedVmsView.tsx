'use client'

import React, { useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Box,
  Card,
  CardContent,
  Chip,
  IconButton,
  Stack,
  Tooltip as MuiTooltip,
  Typography,
} from '@mui/material'

import VmsTable, { VmRow, TrendPoint } from '@/components/VmsTable'
import { GuestSelectionBar, type GuestSelection } from '@/components/GuestSelection'
import type { GuestTagsWritten } from '@/hooks/useWrittenGuestTags'
import { AllVmItem } from '../InventoryTree'
import type { InventorySelection } from '../types'

type GroupedVmsViewProps = {
  title: string
  icon: string
  groups: {
    key: string
    label: string
    sublabel?: string
    // Free text shown right after the label (a pool's Proxmox comment).
    description?: string
    color?: string
    icon?: React.ReactNode
    vms: AllVmItem[]
  }[]
  allVms: AllVmItem[]
  onVmClick?: (vm: VmRow) => void
  onVmAction: (vm: VmRow, action: 'start' | 'resume' | 'shutdown' | 'stop' | 'pause' | 'suspend' | 'reboot' | 'console' | 'details' | 'clone') => void
  onMigrate?: (vm: VmRow) => void
  onLoadTrendsBatch: (vms: VmRow[]) => Promise<Record<string, TrendPoint[]>>
  onSelect?: (sel: InventorySelection) => void
  favorites?: Set<string>
  onToggleFavorite?: (vm: VmRow) => void
  migratingVmIds?: Set<string>
  showVdcColumn?: boolean
  vdcNameByConn?: Map<string, string>
  nodeStatuses?: Map<string, string | undefined>  // #666: node column pastille, keyed `${connId}:${node}`
  guestSelection?: GuestSelection  // #1218: "Migrate selection" across the groups
  /** The tags each guest ends with after a tag change of the selection (#1630). */
  onTagsWritten?: GuestTagsWritten
  /** Action next to the expand/collapse buttons of the header (the Pools view's Create pool). */
  headerAction?: React.ReactNode
  /** Icon button at the end of a group row, before its count (the Pools view's Members). */
  groupAction?: { icon: string; label: string; show: (key: string) => boolean; onClick: (key: string) => void }
}

function GroupedVmsView({ title, icon, groups, allVms, onVmClick, onVmAction, onMigrate, onLoadTrendsBatch, onSelect, favorites, onToggleFavorite, migratingVmIds, showVdcColumn, vdcNameByConn, nodeStatuses, guestSelection, onTagsWritten, headerAction, groupAction }: Readonly<GroupedVmsViewProps>) {
  const t = useTranslations()
  // Par défaut, TOUS les groupes sont repliés
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  
  const toggleGroup = (key: string) => {
    setExpanded(prev => {
      const next = new Set(prev)

      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }

      
return next
    })
  }
  
  const expandAll = () => setExpanded(new Set(groups.map(g => g.key)))
  const collapseAll = () => setExpanded(new Set())
  
  // Convertir AllVmItem en VmRow
  const toVmRow = (vm: AllVmItem): VmRow => ({
    id: `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}`,
    connId: vm.connId,
    node: vm.node,
    vmid: vm.vmid,
    name: vm.name,
    type: vm.type,
    status: vm.status || 'unknown',
    cpu: vm.status === 'running' && vm.cpu !== undefined ? Math.min(100, vm.cpu * 100) : undefined,
    maxcpu: vm.maxcpu,
    ram: vm.status === 'running' && vm.mem !== undefined && vm.maxmem ? (vm.mem / vm.maxmem) * 100 : undefined,
    mem: vm.mem,
    maxmem: vm.maxmem,
    disk: vm.disk,
    maxdisk: vm.maxdisk,
    diskTotal: vm.diskTotal,
    uptime: vm.uptime,
    ip: vm.ip,
    snapshots: vm.snapshots,
    tags: vm.tags,
    template: vm.template,
    hastate: vm.hastate,
    hagroup: vm.hagroup,
    isCluster: vm.isCluster,
    osInfo: vm.osInfo,
    lock: vm.lock,
    vdcName: vdcNameByConn?.get(vm.connId),
  })
  
  return (
    <Box sx={{ height: 'calc(100vh - 76px - var(--taskbar-height, 0px) - var(--top-banner-height, 0px))', display: 'flex', flexDirection: 'column', overflow: 'hidden', fontSize: 13 }}>
      <Card variant="outlined" sx={{ width: '100%', flex: 1, minHeight: 0, borderRadius: 0, border: 'none', display: 'flex', flexDirection: 'column' }}>
        <CardContent sx={{ p: 0, '&:last-child': { pb: 0 }, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {/* Header */}
          <Box sx={{ 
            px: 2, 
            py: 1.5, 
            borderBottom: '1px solid', 
            borderColor: 'divider',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}>
            <Typography sx={{ fontWeight: 900, display: 'flex', alignItems: 'center', gap: 1, fontSize: 13 }}>
              <i className={icon} style={{ fontSize: 18, opacity: 0.7 }} />
              {title} ({groups.length} {t('inventoryPage.groups')}, {allVms.length} VMs)
            </Typography>
            <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
              {guestSelection && <GuestSelectionBar selection={guestSelection} inline onTagsWritten={onTagsWritten} />}
              {headerAction}
              <MuiTooltip title={t('inventoryPage.expandAll')}>
                <IconButton size="small" onClick={expandAll}>
                  <i className="ri-expand-up-down-line" style={{ fontSize: 16 }} />
                </IconButton>
              </MuiTooltip>
              <MuiTooltip title={t('inventoryPage.collapseAll')}>
                <IconButton size="small" onClick={collapseAll}>
                  <i className="ri-collapse-vertical-line" style={{ fontSize: 16 }} />
                </IconButton>
              </MuiTooltip>
            </Stack>
          </Box>
          
          {/* Groups */}
          <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            {groups.map(group => {
              const isExpanded = expanded.has(group.key)
              const runningCount = group.vms.filter(v => v.status === 'running').length
              
              return (
                <Box key={group.key}>
                  {/* Group Header */}
                  <Box
                    onClick={() => toggleGroup(group.key)}
                    sx={{
                      px: 2,
                      py: 1,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 1,
                      cursor: 'pointer',
                      bgcolor: isExpanded ? 'action.selected' : 'action.hover',
                      borderBottom: '1px solid',
                      borderColor: 'divider',
                      '&:hover': { bgcolor: 'action.selected' }
                    }}
                  >
                    <i 
                      className={isExpanded ? 'ri-subtract-line' : 'ri-add-line'} 
                      style={{ fontSize: 18, opacity: 0.7 }} 
                    />
                    {group.icon}
                    {group.color && (
                      <Box sx={{
                        width: 12,
                        height: 12,
                        borderRadius: 0.5,
                        bgcolor: group.color
                      }} />
                    )}
                    <Typography sx={{ fontWeight: 700, flex: group.description ? 'none' : 1, fontSize: 13 }}>
                      {group.label}
                    </Typography>
                    {group.description && (
                      <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: 13, color: 'text.secondary' }}>
                        {group.description}
                      </Typography>
                    )}
                    {group.sublabel && (
                      <Typography variant="caption" sx={{ opacity: 0.6, fontSize: 11 }}>
                        {group.sublabel}
                      </Typography>
                    )}
                    {groupAction?.show(group.key) && (
                      <MuiTooltip title={groupAction.label}>
                        <IconButton
                          size="small"
                          aria-label={groupAction.label}
                          onClick={e => { e.stopPropagation(); groupAction.onClick(group.key) }}
                          sx={{ p: 0.25 }}
                        >
                          <i className={groupAction.icon} style={{ fontSize: 16 }} />
                        </IconButton>
                      </MuiTooltip>
                    )}
                    <Chip
                      size="small"
                      label={`${runningCount}/${group.vms.length}`}
                      color={runningCount > 0 ? 'success' : 'default'}
                      sx={{ height: 20, fontSize: 11 }}
                    />
                  </Box>
                  
                  {/* VMs Table - seulement si expanded (les trends ne se chargent que si visible) */}
                  {isExpanded && (
                    <Box sx={{ borderBottom: '1px solid', borderColor: 'divider' }}>
                      <VmsTable
                        vms={group.vms.map(toVmRow)}
                        compact
                        showTrends
                        showActions
                        nodeStatuses={nodeStatuses}
                        onLoadTrendsBatch={onLoadTrendsBatch}
                        onVmClick={onVmClick}
                        onVmAction={onVmAction}
                        onMigrate={onMigrate}
                        maxHeight="auto"
                        favorites={favorites}
                        onToggleFavorite={onToggleFavorite}
                        migratingVmIds={migratingVmIds}
                        showVdcColumn={showVdcColumn}
                        {...guestSelection?.tableProps}
                      />
                    </Box>
                  )}
                </Box>
              )
            })}
          </Box>
        </CardContent>
      </Card>
    </Box>
  )
}


export default GroupedVmsView
