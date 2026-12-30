'use client'
import { useId } from 'react'
import { Box, Button, Checkbox, FormControlLabel, InputAdornment, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { FLOW_KINDS, type GroupMode } from '@/lib/k8s/topology/view'

/** Kinds known only to the topology: their labels live in its own messages. */
const TOPOLOGY_ONLY_KINDS = new Set(['podGroup', 'replicaset', 'secret', 'hpa'])

export function ClusterFilters({
  flow, onFlow, grouping, onGrouping, search, onSearch, kindCounts, kinds, onToggleKind, onFoldAll, onUnfoldAll, noMatch = false,
}: {
  flow: boolean
  onFlow: (flow: boolean) => void
  grouping: GroupMode
  onGrouping: (mode: GroupMode) => void
  search: string
  onSearch: (q: string) => void
  /** Every kind of the cluster with its count. */
  kindCounts: Array<[string, number]>
  kinds: Set<string>
  onToggleKind: (kind: string) => void
  onFoldAll: () => void
  onUnfoldAll: () => void
  /** The search found nothing. */
  noMatch?: boolean
}) {
  const t = useTranslations('kubernetes.topology')
  const tKind = useTranslations('kubernetes.explorer.kind')
  const viewLabel = useId()
  const groupLabel = useId()
  const kindLabel = (kind: string): string => {
    if (TOPOLOGY_ONLY_KINDS.has(kind)) return t(`kind${kind.charAt(0).toUpperCase()}${kind.slice(1)}`)
    return tKind.has(kind) ? tKind(kind) : kind
  }

  return (
    <Box sx={{ width: 240, flexShrink: 0, borderRight: '1px solid', borderColor: 'divider', p: 1.5, display: 'flex', flexDirection: 'column', gap: 1.5, overflowY: 'auto' }}>
      <Box>
        <Typography id={viewLabel} variant="caption" sx={{ color: 'text.secondary' }}>{t('view.label')}</Typography>
        <ToggleButtonGroup aria-labelledby={viewLabel} size="small" exclusive fullWidth value={flow ? 'flow' : 'resources'} onChange={(_, v) => { if (v) onFlow(v === 'flow') }}>
          <ToggleButton value="resources" sx={{ textTransform: 'none' }}>{t('view.resources')}</ToggleButton>
          <ToggleButton value="flow" sx={{ textTransform: 'none' }}>{t('view.flow')}</ToggleButton>
        </ToggleButtonGroup>
      </Box>
      <Box>
        <Typography id={groupLabel} variant="caption" sx={{ color: 'text.secondary' }}>{t('groupBy.label')}</Typography>
        <ToggleButtonGroup aria-labelledby={groupLabel} size="small" exclusive fullWidth value={grouping} onChange={(_, v) => { if (v) onGrouping(v) }}>
          {(['namespace', 'app', 'none'] as const).map(m => (
            <ToggleButton key={m} value={m} sx={{ textTransform: 'none', px: 0.5 }}>{t(`groupBy.${m}`)}</ToggleButton>
          ))}
        </ToggleButtonGroup>
      </Box>
      <TextField
        size="small"
        value={search}
        onChange={e => onSearch(e.target.value)}
        placeholder={t('search')}
        slotProps={{
          htmlInput: { 'aria-label': t('search') },
          input: { startAdornment: <InputAdornment position="start"><Box component="i" className="ri-search-line" sx={{ fontSize: 16 }} /></InputAdornment> },
        }}
      />
      {noMatch && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('searchNone')}</Typography>}
      <Box sx={{ display: 'flex', gap: 1 }}>
        <Button size="small" onClick={onFoldAll} sx={{ textTransform: 'none', flex: 1 }}>{t('foldAll')}</Button>
        <Button size="small" onClick={onUnfoldAll} sx={{ textTransform: 'none', flex: 1 }}>{t('unfoldAll')}</Button>
      </Box>
      <Box role="group" aria-label={t('kinds')}>
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('kinds')}</Typography>
        {[...kindCounts].sort(([a], [b]) => kindLabel(a).localeCompare(kindLabel(b))).map(([kind, count]) => (
          <FormControlLabel
            key={kind}
            disabled={flow && !FLOW_KINDS.has(kind)}
            sx={{ display: 'flex', mr: 0, '& .MuiFormControlLabel-label': { fontSize: '0.8rem', flex: 1, display: 'flex' } }}
            control={<Checkbox size="small" checked={kinds.has(kind)} onChange={() => onToggleKind(kind)} sx={{ py: 0.25 }} />}
            label={<><span>{kindLabel(kind)}</span><Box component="span" sx={{ ml: 'auto', color: 'text.secondary' }}>{count}</Box></>}
          />
        ))}
      </Box>
    </Box>
  )
}
