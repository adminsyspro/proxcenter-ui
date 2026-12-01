'use client'

import { Box, IconButton, InputAdornment, Tab, Tabs, TextField, Tooltip } from '@mui/material'
import { useTranslations } from 'next-intl'

import type { PolicyDiff } from '@/lib/microseg/pendingChanges'

import { POLICY_SECTIONS, type PolicySection } from './microsegTabTypes'

/** Which sections hold a change of the draft not applied yet (none while the diff is unknown). */
export function changedSections(diff: PolicyDiff | null): Record<PolicySection, boolean> {
  if (!diff) return { zones: false, rules: false, groups: false, flows: false }
  const { assignments: a, selections: s } = diff
  return {
    zones: diff.zones.size > 0 || diff.removedZones.length > 0 || diff.exceptions.size > 0 || diff.removedExceptions.length > 0 || diff.members > 0 || diff.prefix,
    rules: a.added.length + a.changed.length + a.removed.length + a.moved.length > 0,
    groups: s.added.length + s.changed.length + s.removed.length > 0,
    flows: diff.flows.size > 0 || diff.removedFlows.length > 0,
  }
}

type Props = {
  value: PolicySection
  onChange: (next: PolicySection) => void
  /** The count of each section: what matches the search while there is one, the whole list otherwise. */
  counts: Record<PolicySection, number>
  changed: Record<PolicySection, boolean>
  /** The search of the four sections, right of the tabs. */
  search: string
  onSearch: (next: string) => void
}

/**
 * The four sections of the Policy sub-tab as a row of tabs, in the style of the sub-tabs above it: each with its count
 * and, when the draft changed something in it that is not applied yet, a dot. Right of the tabs, one search for the four
 * sections (each keeps what holds its text, and its tab counts it).
 */
export default function PolicySectionBar({ value, onChange, counts, changed, search, onSearch }: Readonly<Props>) {
  const t = useTranslations('microsegPilot.policy.sections')
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', mb: 1.5, borderBottom: 1, borderColor: 'divider' }}>
    <Tabs
      value={value}
      onChange={(_e, next: PolicySection) => onChange(next)}
      variant='scrollable'
      scrollButtons='auto'
      aria-label={t('label')}
      sx={{ flex: '1 1 auto', minWidth: 0 }}
    >
      {POLICY_SECTIONS.map(section => (
        <Tab
          key={section}
          value={section}
          data-section={section}
          aria-label={`${t(section)} ${counts[section]}${changed[section] ? `, ${t('changed')}` : ''}`}
          sx={{ textTransform: 'none', fontWeight: 600 }}
          label={(
            <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
              {t(section)}
              <Box component='span' sx={{ color: 'text.secondary', fontWeight: 400 }}>{counts[section]}</Box>
              {changed[section] && (
                <Tooltip title={t('changed')}>
                  <Box component='span' aria-hidden sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: 'warning.main', flexShrink: 0 }} />
                </Tooltip>
              )}
            </Box>
          )}
        />
      ))}
    </Tabs>
      <TextField
        size='small'
        value={search}
        onChange={e => onSearch(e.target.value)}
        placeholder={t('search')}
        slotProps={{
          htmlInput: { 'aria-label': t('searchLabel') },
          input: {
            startAdornment: <InputAdornment position='start'><i className='ri-search-line' /></InputAdornment>,
            endAdornment: search ? (
              <InputAdornment position='end'>
                <IconButton size='small' edge='end' aria-label={t('clearSearch')} onClick={() => onSearch('')}><i className='ri-close-line' /></IconButton>
              </InputAdornment>
            ) : null,
          },
        }}
        sx={{ flex: '0 1 300px', minWidth: 200, ml: 'auto', mb: 0.5 }}
      />
    </Box>
  )
}
