'use client'
import { useMemo, useState } from 'react'
import {
  Alert, Box, Button, Chip, Drawer, IconButton, InputAdornment, Table, TableBody, TableCell, TableHead, TablePagination, TableRow,
  TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { groupViolations, violationsOfResource, type GroupBy, type Violation } from '@/lib/k8s/policies/reports'
import type { ResourceListItem } from '@/lib/k8s/types'
import { KindIcon } from '../KindIcon'
import { usePaginationLabels } from '../usePaginationLabels'
import { sidePanelSlots } from '../sidePanel'
import { PAGE_SIZES, filterViolations, violationKey, type ViolationsInfo } from './policiesUi'

const ROW_SX = { '& td': { py: 0.5, height: 36, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } } as const

type Group = { by: GroupBy; key: string } | null

/** A policy's name as the view says it: ProxCenter's rules by their name, others as written. */
function usePolicyLabel() {
  const t = useTranslations('kubernetes.policies')
  return (v: Pick<Violation, 'policy' | 'rule'>) => (v.rule ? t(`rule.${v.rule}.name`) : v.policy)
}

/**
 * What the policy reports hold that did not pass: grouped by policy or by
 * namespace (a group filters the list), every result in a paginated list,
 * and a drawer per resource with a way to its own drawer in the explorer.
 */
export function ViolationsTab({ info, namespace, initialPolicy, onOpenResource }: {
  info: ViolationsInfo
  namespace: string
  initialPolicy?: string | null
  onOpenResource?: (kind: string, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.policies')
  const pager = usePaginationLabels()
  const label = usePolicyLabel()
  const [by, setBy] = useState<GroupBy>('policy')
  const [group, setGroup] = useState<Group>(initialPolicy ? { by: 'policy', key: initialPolicy } : null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  const [open, setOpen] = useState<Violation | null>(null)

  const inNamespace = useMemo(() => filterViolations(info.violations, null, namespace, ''), [info.violations, namespace])
  const groups = useMemo(() => groupViolations(inNamespace, by), [inNamespace, by])
  const rows = useMemo(() => filterViolations(info.violations, group, namespace, search), [info.violations, group, namespace, search])
  const visible = rows.slice(page * pageSize, (page + 1) * pageSize)
  const policyOf = (key: string) => inNamespace.find(v => v.policy === key) ?? { policy: key, rule: null }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <ToggleButtonGroup size="small" exclusive value={by} onChange={(_, v: GroupBy | null) => { if (v) { setBy(v); setGroup(null); setPage(0) } }}>
          <ToggleButton value="policy" sx={{ py: 0.25, px: 1.25, textTransform: 'none' }}>{t('groupBy.policy')}</ToggleButton>
          <ToggleButton value="namespace" sx={{ py: 0.25, px: 1.25, textTransform: 'none' }}>{t('groupBy.namespace')}</ToggleButton>
        </ToggleButtonGroup>
        <Box sx={{ flex: 1 }} />
        <TextField
          size="small" value={search} onChange={e => { setSearch(e.target.value); setPage(0) }} placeholder={t('search')} sx={{ width: 260 }}
          slotProps={{ input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> }, htmlInput: { 'aria-label': t('search') } }}
        />
      </Box>

      {info.truncated && <Alert severity="warning">{t('truncated')}</Alert>}
      {info.scope === 'projects' && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('scopeProjects')}</Typography>}

      {groups.length > 0 && (
        <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }} data-testid="violation-groups">
          {groups.map(g => {
            const picked = group !== null && group.by === by && group.key === g.key
            return (
              <Chip
                key={g.key} size="small" variant={picked ? 'filled' : 'outlined'} color={picked ? 'primary' : 'default'}
                label={`${by === 'policy' ? label(policyOf(g.key)) : g.key} · ${g.resources}`}
                onClick={() => { setGroup(picked ? null : { by, key: g.key }); setPage(0) }}
              />
            )
          })}
        </Box>
      )}

      {info.violations.length === 0 && <Typography sx={{ color: 'text.secondary' }}>{t('noViolations')}</Typography>}

      {rows.length > 0 && (
        <>
          <Table size="small" sx={{ tableLayout: 'fixed', ...ROW_SX }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 36 }} />
                <TableCell sx={{ width: '22%' }}>{t('col.resource')}</TableCell>
                <TableCell sx={{ width: '14%' }}>{t('col.namespace')}</TableCell>
                <TableCell sx={{ width: '20%' }}>{t('col.policy')}</TableCell>
                <TableCell>{t('col.message')}</TableCell>
                <TableCell sx={{ width: 104 }}>{t('col.result')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {visible.map(v => {
                const def = kindByApiKind(v.kind.toLowerCase())
                return (
                  <TableRow key={violationKey(v)} hover sx={{ cursor: 'pointer' }} onClick={() => setOpen(v)}>
                    <TableCell><KindIcon icon={def?.icon ?? 'ri-box-3-line'} iconImg={def?.iconImg} size={16} /></TableCell>
                    <TableCell sx={{ fontWeight: 600 }}><Tooltip title={`${v.kind} ${v.name}`}><span>{v.name}</span></Tooltip></TableCell>
                    <TableCell>{v.namespace}</TableCell>
                    <TableCell><Tooltip title={v.policy}><span>{label(v)}</span></Tooltip></TableCell>
                    <TableCell><Tooltip title={v.message}><span>{v.message}</span></Tooltip></TableCell>
                    <TableCell><Chip size="small" variant="outlined" color={v.result === 'warn' ? 'default' : 'warning'} label={t(`result.${v.result}`)} /></TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          <TablePagination
            {...pager} component="div" count={rows.length} page={page} onPageChange={(_, p) => setPage(p)}
            rowsPerPage={pageSize} rowsPerPageOptions={PAGE_SIZES} onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
          />
        </>
      )}

      <ResourceDrawer violation={open} all={info.violations} onClose={() => setOpen(null)} onOpenResource={onOpenResource} />
    </Box>
  )
}

/** One resource: every policy it breaks, and its own drawer in the explorer. */
function ResourceDrawer({ violation, all, onClose, onOpenResource }: {
  violation: Violation | null
  all: Violation[]
  onClose: () => void
  onOpenResource?: (kind: string, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.policies')
  const label = usePolicyLabel()
  const results = violation ? violationsOfResource(all, violation) : []
  const def = violation ? kindByApiKind(violation.kind.toLowerCase()) : null
  return (
    <Drawer anchor="right" open={!!violation} onClose={onClose} slotProps={sidePanelSlots(640)}>
      {violation && (
        <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <KindIcon icon={def?.icon ?? 'ri-box-3-line'} iconImg={def?.iconImg} size={18} />
            <Typography variant="h6" sx={{ fontSize: '1rem', flex: 1 }} noWrap>{violation.name}</Typography>
            <IconButton size="small" aria-label={t('close')} onClick={onClose}><i className="ri-close-line" /></IconButton>
          </Box>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{`${violation.kind} · ${violation.namespace || t('clusterScope')}`}</Typography>
          {def && onOpenResource && (
            <Box>
              <Button size="small" variant="outlined" startIcon={<i className="ri-external-link-line" />} onClick={() => {
                onClose()
                onOpenResource(def.apiKind, { kind: def.apiKind, name: violation.name, namespace: violation.namespace || undefined, uid: '', createdAt: '', summary: {} } as ResourceListItem)
              }}>{t('openResource')}</Button>
            </Box>
          )}
          <Table size="small" sx={{ '& td': { verticalAlign: 'top' } }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: '35%' }}>{t('col.policy')}</TableCell>
                <TableCell>{t('col.message')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {results.map(r => (
                <TableRow key={violationKey(r)}>
                  <TableCell><Tooltip title={r.policy}><span>{label(r)}</span></Tooltip></TableCell>
                  <TableCell sx={{ whiteSpace: 'normal', wordBreak: 'break-word' }}>{r.message}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}
    </Drawer>
  )
}
