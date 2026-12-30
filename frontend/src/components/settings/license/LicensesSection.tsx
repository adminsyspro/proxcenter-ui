'use client'

import type { useTranslations } from 'next-intl'
import { Box, Button, Card, Chip, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from '@mui/material'

import { leaseDaysLeft } from '@/components/settings/leaseDays'
import { Features, optionDisplayName } from '@/lib/license/features'

import type { HeldLicense } from '@/lib/license/summary'
import type { LicenseTableRow, TenantRollupRow } from '@/lib/license/view'

import { formatDate } from './format'

type Translate = ReturnType<typeof useTranslations>

// A table row; a license held only on proxcenter.io (moved to another
// instance) has no local row: heldOnly, with the label proxcenter.io gives.
export type LicenseSectionRow = LicenseTableRow & { label?: string; heldOnly?: boolean }

// The name given on proxcenter.io first, then what the key says.
function licenseName(row: LicenseSectionRow, held: HeldLicense | undefined, t: Translate): string {
  if (held?.label) return held.label
  if (row.role === 'option') return row.capabilities?.length ? row.capabilities.map(optionDisplayName).join(', ') : t('settings.licenseTab.licenses.roleOption')
  if (row.edition === 'enterprise' || row.edition === 'enterprise_plus') return t('settings.licenseTab.summary.enterprise')
  if (row.edition) return row.edition

  return row.label || t('settings.licenseTab.licenses.unknown')
}

function roleLabel(row: LicenseSectionRow, t: Translate): string {
  return t(`settings.licenseTab.licenses.role${row.role === 'primary' ? 'Primary' : row.role === 'option' ? 'Option' : 'Import'}`)
}

const isK8sKey = (row: LicenseSectionRow) => row.role === 'option' && !row.heldOnly && !!row.capabilities?.includes(Features.KUBERNETES)

/**
 * The K8S add-on keys that count: active, and the latest of their series (a
 * renewal or a quantity change replaces the earlier key; keys without a
 * series count each on their own, as the orchestrator sums them).
 */
function countingK8sRows(rows: LicenseSectionRow[]): Set<string> {
  const latest = new Map<string, LicenseSectionRow>()
  for (const row of rows) {
    if (!isK8sKey(row) || row.state !== 'active') continue
    const key = row.series || `id:${row.licenseId}`
    const held = latest.get(key)
    const newer = !held || (row.issuedAt ?? '') > (held.issuedAt ?? '') || ((row.issuedAt ?? '') === (held.issuedAt ?? '') && row.licenseId > held.licenseId)
    if (newer) latest.set(key, row)
  }
  return new Set([...latest.values()].map(r => r.rowId))
}

// The nodes column of a row: an edition key's Proxmox nodes, the K8S add-on's
// Kubernetes nodes (licensed by this key, in use in the installation) on a
// key that counts, a dash for a replaced or inactive one, another add-on or a
// license held elsewhere.
function nodesCellText({ row, k8sNodesInUse, counting, t }: { row: LicenseSectionRow; k8sNodesInUse: number | null; counting: Set<string>; t: Translate }): string {
  if (isK8sKey(row) && counting.has(row.rowId)) {
    const licensed = row.quantities?.[Features.KUBERNETES] ?? 0
    return k8sNodesInUse === null
      ? t('settings.licenseTab.licenses.k8sNodesLicensed', { licensed })
      : t('settings.licenseTab.licenses.k8sNodes', { licensed, used: k8sNodesInUse })
  }
  if (row.role === 'option' || row.heldOnly) return '—'
  return row.unlimited ? t('settings.licenseTab.summary.unlimited') : `${row.usedNodes} / ${row.maxNodes}`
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
// decides how loud a license over its own limit reads. k8sNodesInUse: the
// Kubernetes nodes of the installation (null while unknown), on the K8S row.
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
  k8sNodesInUse?: number | null
}

export default function LicensesSection({ rows, held, t, locale, connName, canImport, perTenant, effectiveLicenseId = null, fleetExceeded = false, onImport, onEditMapping, onRemove, onDeactivate, k8sNodesInUse = null }: LicensesSectionProps) {
  const msp = rows.some(r => r.role === 'import')
  const k8sCounting = countingK8sRows(rows)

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
              <TableCell>{t('settings.licenseTab.licenses.colNodes')}</TableCell>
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

              return (
                <TableRow key={row.rowId} hover>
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
                  <TableCell sx={{ fontVariantNumeric: 'tabular-nums', ...(row.exceeded && { color: overflowColor(fleetExceeded), fontWeight: 600 }) }}>
                    {nodesCellText({ row, k8sNodesInUse, counting: k8sCounting, t })}
                  </TableCell>
                  {msp && (
                    <TableCell>
                      {row.role === 'option' || row.heldOnly ? '—' : (row.connectionIds || []).length === 0
                        ? <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('settings.licenseTab.licenses.pool')}</Typography>
                        : row.connectionIds.map(id => connName[id] || id).join(', ')}
                    </TableCell>
                  )}
                  <TableCell sx={{ fontVariantNumeric: 'tabular-nums' }}>{formatDate(row.expiresAt, locale)}</TableCell>
                  <TableCell><StateCell row={row} held={h} fleetExceeded={fleetExceeded} t={t} /></TableCell>
                  <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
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
