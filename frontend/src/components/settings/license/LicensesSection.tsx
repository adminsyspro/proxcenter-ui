'use client'

import type { useTranslations } from 'next-intl'
import { Box, Button, Card, Chip, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from '@mui/material'

import { leaseDaysLeft } from '@/components/settings/leaseDays'
import { Features, optionDisplayName } from '@/lib/license/features'

import { usageLevel, type UsageKind } from '@/lib/license/usage/levels'
import { rowScope } from '@/lib/license/usage/scope'
import type { HeldLicense } from '@/lib/license/summary'
import type { LicenseTableRow, TenantRollupRow } from '@/lib/license/view'

import type { UsageTarget } from './LicenseUsageDialog'
import { formatDate } from './format'

type Translate = ReturnType<typeof useTranslations>

// A table row; a license held only on proxcenter.io (moved to another
// instance) has no local row: heldOnly, with the label proxcenter.io gives.
export type LicenseSectionRow = LicenseTableRow & { label?: string; heldOnly?: boolean }

// The name given on proxcenter.io first, then what the key says.
export function licenseName(row: LicenseSectionRow, held: HeldLicense | undefined, t: Translate): string {
  if (held?.label) return held.label
  if (row.role === 'option') return row.capabilities?.length ? row.capabilities.map(optionDisplayName).join(', ') : t('settings.licenseTab.licenses.roleOption')
  if (row.edition === 'enterprise' || row.edition === 'enterprise_plus') return t('settings.licenseTab.summary.enterprise')
  if (row.edition) return row.edition

  return row.label || t('settings.licenseTab.licenses.unknown')
}

function roleLabel(row: LicenseSectionRow, t: Translate): string {
  return t(`settings.licenseTab.licenses.role${row.role === 'primary' ? 'Primary' : row.role === 'option' ? 'Option' : 'Import'}`)
}

/** The detail of what the license `row` counts. */
export const usageTarget = (row: LicenseSectionRow, kind: UsageKind, name: string, t: Translate, locale: string): UsageTarget => ({
  kind, name, scope: kind === 'proxmox' ? rowScope(row) : '', icon: row.role === 'option' ? 'ri-puzzle-line' : 'ri-key-2-line',
  subtitle: [roleLabel(row, t), row.expiresAt && t('settings.licenseTab.usage.validUntil', { date: formatDate(row.expiresAt, locale) })].filter(Boolean).join(' · '),
})

const carries = (row: LicenseSectionRow, option: string) => row.role === 'option' && !row.heldOnly && !!row.capabilities?.includes(option)

/**
 * The keys of an option that count: active, and the latest of their series (a
 * renewal or a quantity change replaces the earlier key; keys without a
 * series count each on their own, as the orchestrator sums them). The VDI
 * goes on after the end of its last key, which then counts.
 */
export function countingRows(rows: LicenseSectionRow[], option: string): Set<string> {
  const latest = new Map<string, LicenseSectionRow>()
  const keys = rows.filter(r => carries(r, option))
  const active = keys.filter(r => r.state === 'active')
  for (const row of active.length > 0 || option !== Features.VDI ? active : keys.filter(r => r.state === 'expired')) {
    const key = row.series || `id:${row.licenseId}`
    const held = latest.get(key)
    const newer = !held || (row.issuedAt ?? '') > (held.issuedAt ?? '') || ((row.issuedAt ?? '') === (held.issuedAt ?? '') && row.licenseId > held.licenseId)
    if (newer) latest.set(key, row)
  }
  return new Set([...latest.values()].map(r => r.rowId))
}

/** What an option counts in the whole installation; `licensed` null when its key carries no quantity. */
export type OptionUsage = { used: number; licensed: number | null }

// What a license counts: an edition key its Proxmox nodes, the K8S add-on the
// Kubernetes nodes and the VDI its connected users, those of the installation,
// on a key that counts. Null for a replaced or inactive key, another add-on or
// a license held elsewhere: they have nothing to show.
function rowUsage(row: LicenseSectionRow, options: Record<'kubernetes' | 'vdi', { usage: OptionUsage | null; counting: Set<string> }>): { kind: UsageKind; usage: OptionUsage | null } | null {
  for (const kind of ['kubernetes', 'vdi'] as const) {
    if (options[kind].counting.has(row.rowId)) return { kind, usage: options[kind].usage }
  }
  if (row.role === 'option' || row.heldOnly || !['active', 'exceeded'].includes(row.state)) return null
  if (row.uncounted) return null
  return { kind: 'proxmox', usage: { used: row.usedNodes, licensed: row.unlimited ? null : row.maxNodes } }
}

function UsageCell({ row, shown, fleetExceeded, t }: { row: LicenseSectionRow; shown: ReturnType<typeof rowUsage>; fleetExceeded: boolean; t: Translate }) {
  if (!shown) return '-'
  const { kind, usage } = shown
  if (!usage) return kind === 'kubernetes' ? t('settings.licenseTab.licenses.k8sNodesLicensed', { licensed: row.quantities?.[Features.KUBERNETES] ?? 0 }) : '-'
  const { used, licensed } = usage
  const unit = kind === 'vdi' ? 'users' : 'nodes'
  if (licensed === null) {
    return kind === 'vdi'
      ? <>{t('settings.licenseTab.usage.users', { count: used })}{', '}<Box component='span' sx={{ color: 'warning.main' }}>{t('settings.licenseTab.usage.noQuantityInline')}</Box></>
      : t('settings.licenseTab.usage.nodesUnlimited', { count: used })
  }
  const level = usageLevel(used, licensed)
  const color = kind === 'proxmox' ? (row.exceeded ? overflowColor(fleetExceeded) : undefined)
    : level === 'over' ? 'error.main' : level === 'near' && kind === 'vdi' ? 'warning.main' : undefined
  return <Box component='span' sx={color ? { color, fontWeight: 600 } : undefined}>{t(`settings.licenseTab.usage.${unit}Of`, { used, licensed })}</Box>
}

// Over its own limit: red when the fleet is over too, otherwise amber with
// the reason the instance still works (the fleet's spare capacity).
const overflowColor = (fleetExceeded: boolean) => (fleetExceeded ? 'error.main' : 'warning.main')

// A held license moved to another instance reads as such; otherwise the
// state the orchestrator gives, in words.
function StateCell({ row, held, fleetExceeded, t }: { row: LicenseSectionRow; held: HeldLicense | undefined; fleetExceeded: boolean; t: Translate }) {
  if (held?.lost) {
    const days = leaseDaysLeft(held.grace_until)

    return (
      <Typography variant='body2' sx={{ color: days === null ? 'error.main' : 'warning.main' }}>
        {days === null ? t('settings.licenseTab.licenses.movedEnded') : t('settings.licenseTab.licenses.moved', { days })}
      </Typography>
    )
  }

  const known = ['active', 'expired', 'invalid', 'exceeded']
  const state = known.includes(row.state) ? row.state : 'unknown'
  const label = (
    <Typography variant='body2' sx={{ color: state === 'active' ? 'text.secondary' : state === 'exceeded' ? overflowColor(fleetExceeded) : 'error.main' }}>
      {t(`settings.licenseTab.licenses.state.${state}`)}
    </Typography>
  )

  if (state === 'exceeded' && !fleetExceeded) return <Tooltip title={t('settings.licenseTab.licenses.exceededCovered')}>{label}</Tooltip>

  return label
}

// effectiveLicenseId: the import standing in for the primary, if any; its
// row says so next to its name. fleetExceeded: node_status.exceeded, which
// decides how loud a license over its own limit reads. k8sUsage, vdiUsage: what
// the installation counts for each option (null while unknown). onOpen: the
// detail of what a license counts.
interface LicensesSectionProps {
  rows: LicenseSectionRow[]
  held: Map<string, HeldLicense>
  t: Translate
  locale: string
  connName: Record<string, string>
  canImport: boolean
  perTenant: TenantRollupRow[]
  effectiveLicenseId?: string | null
  fleetExceeded?: boolean
  onImport: () => void
  onEditMapping: (row: LicenseSectionRow) => void
  onRemove: (row: LicenseSectionRow) => void
  onDeactivate: () => void
  k8sUsage?: OptionUsage | null
  vdiUsage?: OptionUsage | null
  onOpen: (target: UsageTarget) => void
}

export default function LicensesSection({ rows, held, t, locale, connName, canImport, perTenant, effectiveLicenseId = null, fleetExceeded = false, onImport, onEditMapping, onRemove, onDeactivate, k8sUsage = null, vdiUsage = null, onOpen }: LicensesSectionProps) {
  const msp = rows.some(r => r.role === 'import')
  const options = {
    kubernetes: { usage: k8sUsage, counting: countingRows(rows, Features.KUBERNETES) },
    vdi: { usage: vdiUsage, counting: countingRows(rows, Features.VDI) },
  }

  return (
    <Card variant='outlined' sx={{ mb: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, px: 2.5, py: 1.75 }}>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('settings.licenseTab.licenses.title')}</Typography>
        <Typography variant='body2' sx={{ color: 'text.secondary', flex: 1 }}>
          {t('settings.licenseTab.summary.licenseCount', { count: rows.length })}
        </Typography>
        {canImport && (
          <Button size='small' variant='outlined' onClick={onImport} startIcon={<i className='ri-add-line' />}>
            {t('settings.licenseTab.licenses.import')}
          </Button>
        )}
      </Box>

      <Box sx={{ overflowX: 'auto' }}>
        <Table size='small' sx={{ '& td, & th': { borderColor: 'divider' }, '& tr:last-child td': { borderBottom: 0 } }}>
          <TableHead>
            <TableRow>
              <TableCell>{t('settings.licenseTab.licenses.colLicense')}</TableCell>
              <TableCell>{t('settings.licenseTab.usage.column')}</TableCell>
              {msp && <TableCell>{t('settings.licenseTab.licenses.colClusters')}</TableCell>}
              <TableCell>{t('settings.licenseTab.licenses.colValidUntil')}</TableCell>
              <TableCell>{t('settings.licenseTab.licenses.colState')}</TableCell>
              <TableCell align='right' />
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(row => {
              const h = held.get(row.licenseId)
              const sub = [roleLabel(row, t), row.role === 'primary' ? null : row.licensedTo].filter(Boolean).join(' · ')
              const shown = rowUsage(row, options)
              const open = shown
                ? () => onOpen(usageTarget(row, shown.kind, licenseName(row, h, t), t, locale))
                : undefined

              return (
                <TableRow
                  key={row.rowId} hover sx={open && { cursor: 'pointer' }} tabIndex={open ? 0 : undefined} onClick={open}
                  onKeyDown={open && ((e: React.KeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open() } })}
                >
                  <TableCell sx={{ py: 1.25 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                      <Box sx={{ width: 32, height: 32, borderRadius: 1.5, bgcolor: 'action.hover', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: 'text.secondary' }}>
                        <i className={row.role === 'option' ? 'ri-puzzle-line' : 'ri-key-2-line'} style={{ fontSize: 16 }} aria-hidden='true' />
                      </Box>
                      <Box sx={{ minWidth: 0 }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                          <Typography variant='body2' sx={{ fontWeight: 600 }}>{licenseName(row, h, t)}</Typography>
                          {effectiveLicenseId && row.licenseId === effectiveLicenseId && (
                            <Chip size='small' variant='outlined' color='success' label={t('settings.licenseTab.licenses.providesEdition')} />
                          )}
                        </Box>
                        <Typography variant='caption' sx={{ color: 'text.secondary' }} title={row.licenseId}>{sub}</Typography>
                      </Box>
                    </Box>
                  </TableCell>
                  <TableCell sx={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}><UsageCell row={row} shown={shown} fleetExceeded={fleetExceeded} t={t} /></TableCell>
                  {msp && (
                    <TableCell>
                      {row.role === 'option' || row.heldOnly ? '-' : (row.connectionIds || []).length === 0
                        ? <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('settings.licenseTab.licenses.pool')}</Typography>
                        : row.connectionIds.map(id => connName[id] || id).join(', ')}
                    </TableCell>
                  )}
                  <TableCell sx={{ fontVariantNumeric: 'tabular-nums' }}>{formatDate(row.expiresAt, locale)}</TableCell>
                  <TableCell><StateCell row={row} held={h} fleetExceeded={fleetExceeded} t={t} /></TableCell>
                  <TableCell align='right' sx={{ whiteSpace: 'nowrap', cursor: 'default' }} onClick={e => e.stopPropagation()}>
                    {!row.heldOnly && row.role === 'import' && (
                      <Tooltip title={t('settings.licenseEditMapping')}>
                        <IconButton size='small' onClick={() => onEditMapping(row)} aria-label={t('settings.licenseEditMapping')}><i className='ri-links-line' /></IconButton>
                      </Tooltip>
                    )}
                    {!row.heldOnly && (
                      <Tooltip title={row.role === 'primary' ? t('settings.deactivateLicense') : t('settings.licenseRemoveImport')}>
                        <IconButton size='small' color='error'
                          aria-label={row.role === 'primary' ? t('settings.deactivateLicense') : t('settings.licenseRemoveImport')}
                          onClick={() => (row.role === 'primary' ? onDeactivate() : onRemove(row))}>
                          <i className='ri-delete-bin-line' />
                        </IconButton>
                      </Tooltip>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </Box>

      {perTenant.length > 0 && (
        <Box sx={{ px: 2.5, py: 1.75, borderTop: 1, borderColor: 'divider' }}>
          <Typography variant='body2' sx={{ fontWeight: 600, mb: 1 }}>{t('settings.licensePerTenantTitle')}</Typography>
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            {perTenant.map(tn => (
              <Chip key={tn.tenantId} size='small' variant='outlined'
                label={`${tn.tenantName} · ${tn.unlimited ? t('settings.licenseTab.summary.unlimited') : `${tn.usedNodes} / ${tn.maxNodes}`}`} />
            ))}
          </Box>
        </Box>
      )}
    </Card>
  )
}
