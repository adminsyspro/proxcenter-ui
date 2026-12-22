'use client'
import { useMemo, useState } from 'react'
import {
  Alert, Box, Chip, IconButton, MenuItem, Select, Table, TableBody, TableCell, TableHead, TableRow,
  ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { RevisionSummary } from '@/lib/k8s/helm/release'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { diffLines } from '@/lib/k8s/yamlDiff'
import { DiffGrid } from '../DiffGrid'
import { aspectText, readErrorKey, statusColor, type CompareAspect, type RevisionDetail } from './helmUi'
import type { Loaded } from './useRevision'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'

const PRE_SX = { fontFamily: 'monospace', fontSize: '0.8rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word', m: 0, p: 1.5, borderRadius: 1, border: '1px solid', borderColor: 'divider', overflow: 'auto', flex: 1, minHeight: 0 } as const

function Spinner() {
  return <K8sLoading />
}

/** A revision's loading state as a spinner or an error, null once it is ready. */
function NotReady({ loaded }: { loaded: Loaded<RevisionDetail> | undefined }) {
  const t = useTranslations('kubernetes.helm')
  if (!loaded || loaded.state === 'loading') return <Spinner />
  if (loaded.state === 'error') return <Alert severity="error">{t(`error.${readErrorKey(loaded.code)}`)}</Alert>
  return null
}

export function RevisionSelect({ revisions, value, onChange, label }: { revisions: RevisionSummary[]; value: number; onChange: (rev: number) => void; label: string }) {
  const t = useTranslations('kubernetes.helm')
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
      <Typography variant="body2" sx={{ width: 110, flexShrink: 0 }}>{label}</Typography>
      <Select size="small" value={value} onChange={e => onChange(Number(e.target.value))} sx={{ minWidth: 220 }}>
        {revisions.map(r => (
          <MenuItem key={r.revision} value={r.revision}>
            {t('revisionOption', { revision: r.revision, status: t(`status.${r.status}`) })}
          </MenuItem>
        ))}
      </Select>
    </Box>
  )
}

/** The revisions of the release, newest first, a rollback per line. */
export function HistoryPane({ revisions, current, canManage, onRollback }: { revisions: RevisionSummary[]; current: number | null; canManage: boolean; onRollback: (rev: RevisionSummary) => void }) {
  const t = useTranslations('kubernetes.helm')
  return (
    <Table size="small">
      <TableHead>
        <TableRow>
          <TableCell sx={{ width: 32 }} />
          <TableCell align="right">{t('col.revision')}</TableCell>
          <TableCell>{t('col.status')}</TableCell>
          <TableCell>{t('col.chartVersion')}</TableCell>
          <TableCell>{t('col.appVersion')}</TableCell>
          <TableCell>{t('col.updated')}</TableCell>
          <TableCell>{t('col.description')}</TableCell>
          {canManage && <TableCell sx={{ width: 40 }} />}
        </TableRow>
      </TableHead>
      <TableBody>
        {revisions.map(r => (
          <TableRow key={r.revision} hover>
            <TableCell><i className="ri-history-line" style={{ fontSize: 15, opacity: 0.7 }} /></TableCell>
            <TableCell align="right" sx={{ fontWeight: r.revision === current ? 700 : 400 }}>{r.revision}</TableCell>
            <TableCell><Chip size="small" variant="outlined" color={statusColor(r.status)} label={t(`status.${r.status}`)} /></TableCell>
            <TableCell>{r.chartVersion ?? ''}</TableCell>
            <TableCell>{r.appVersion ?? ''}</TableCell>
            <TableCell>{r.updatedAt ? relativeAge(r.updatedAt) : ''}</TableCell>
            <TableCell sx={{ maxWidth: 220 }}>
              <Tooltip title={r.description ?? ''}>
                <Typography variant="body2" noWrap>{r.description ?? ''}</Typography>
              </Tooltip>
            </TableCell>
            {canManage && (
              <TableCell>
                {r.revision !== current && (
                  <Tooltip title={t('rollback.action', { revision: r.revision })}>
                    <IconButton size="small" aria-label={t('rollback.action', { revision: r.revision })} onClick={() => onRollback(r)}>
                      <i className="ri-arrow-go-back-line" />
                    </IconButton>
                  </Tooltip>
                )}
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** Values (user-supplied or computed) or manifest of one revision. */
export function TextPane({ revisions, revision, onRevision, loaded, aspect }: {
  revisions: RevisionSummary[]
  revision: number
  onRevision: (rev: number) => void
  loaded: Loaded<RevisionDetail> | undefined
  aspect: 'values' | 'manifest' | 'notes'
}) {
  const t = useTranslations('kubernetes.helm')
  const [computed, setComputed] = useState(false)
  const detail = loaded?.state === 'ready' ? loaded.value : null
  let text = ''
  if (detail && aspect === 'values') text = computed ? detail.computedValues : detail.values
  else if (detail && aspect === 'manifest') text = detail.manifest ?? ''
  else if (detail) text = detail.notes
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, flex: 1, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <RevisionSelect revisions={revisions} value={revision} onChange={onRevision} label={t('revision')} />
        <Box sx={{ flex: 1 }} />
        {aspect === 'values' && (
          <ToggleButtonGroup size="small" exclusive value={computed ? 'computed' : 'user'} onChange={(_, v) => v && setComputed(v === 'computed')}>
            <ToggleButton value="user">{t('values.user')}</ToggleButton>
            <ToggleButton value="computed">{t('values.computed')}</ToggleButton>
          </ToggleButtonGroup>
        )}
      </Box>
      <NotReady loaded={loaded} />
      {detail && aspect === 'manifest' && detail.manifest === null && <Alert severity="info">{t('manifestHidden')}</Alert>}
      {detail && aspect !== 'notes' && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('masked')}</Typography>}
      {detail && (text ? <Box component="pre" sx={PRE_SX}>{text}</Box> : <Typography sx={{ color: 'text.secondary' }}>{t(`emptyAspect.${aspect}`)}</Typography>)}
      {detail && aspect === 'manifest' && detail.hooks.length > 0 && (
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {t('hooks', { list: detail.hooks.map(h => `${h.kind}/${h.name} (${h.events.join(', ')})`).join(' · ') })}
        </Typography>
      )}
    </Box>
  )
}

/** Two revisions side by side: values or manifest. */
export function ComparePane({ revisions, left, right, onLeft, onRight, details }: {
  revisions: RevisionSummary[]
  left: number
  right: number
  onLeft: (rev: number) => void
  onRight: (rev: number) => void
  details: Record<number, Loaded<RevisionDetail>>
}) {
  const t = useTranslations('kubernetes.helm')
  const [aspect, setAspect] = useState<CompareAspect>('values')
  const a = details[left]
  const b = details[right]
  const diff = useMemo(
    () => (a?.state === 'ready' && b?.state === 'ready' ? diffLines(aspectText(a.value, aspect), aspectText(b.value, aspect)) : null),
    [a, b, aspect],
  )
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, flex: 1, minHeight: 0 }}>
      <RevisionSelect revisions={revisions} value={left} onChange={onLeft} label={t('compare.from')} />
      <RevisionSelect revisions={revisions} value={right} onChange={onRight} label={t('compare.to')} />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <Typography variant="body2" sx={{ width: 110, flexShrink: 0 }}>{t('compare.what')}</Typography>
        <ToggleButtonGroup size="small" exclusive value={aspect} onChange={(_, v) => v && setAspect(v)}>
          <ToggleButton value="values">{t('values.user')}</ToggleButton>
          <ToggleButton value="computedValues">{t('values.computed')}</ToggleButton>
          <ToggleButton value="manifest">{t('tab.manifest')}</ToggleButton>
        </ToggleButtonGroup>
      </Box>
      {a?.state !== 'ready' && <NotReady loaded={a} />}
      {a?.state === 'ready' && b?.state !== 'ready' && <NotReady loaded={b} />}
      {diff && (
        <>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {diff.changes === 0 ? t('compare.identical') : t('compare.changes', { count: diff.changes })}
            {diff.truncated ? ` ${t('compare.truncated')}` : ''}
          </Typography>
          <DiffGrid
            rows={diff.rows}
            leftLabel={t('revisionShort', { revision: left })}
            rightLabel={t('revisionShort', { revision: right })}
            maxHeight="none"
          />
        </>
      )}
    </Box>
  )
}
