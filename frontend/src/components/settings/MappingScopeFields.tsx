'use client'

// Scope and target of one SSO group mapping row (roadmap#59), mounted by the
// LDAP and the OIDC tab. Without a scope the row follows the role's own.

import { useEffect, useMemo, useState } from 'react'

import { useTranslations } from 'next-intl'

import { Autocomplete, FormControl, InputLabel, MenuItem, Select, TextField } from '@mui/material'

import { buildScopeOptions } from '@/app/(dashboard)/security/rbac/scope-options'
import { FREE_TEXT_SCOPES, type MappingRowExtras, type MappingScopeType } from '@/lib/auth/groupMapping'

/** The fields of a row wrap between its order buttons and its delete button, which stay put. */
export const MAPPING_ROW_SX = { display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 } as const

/** A text field, a select and an autocomplete size themselves apart: one height for all. */
export const MAPPING_FIELDS_SX = { display: 'flex', flexWrap: 'wrap', flex: 1, minWidth: 0, gap: 1, '& .MuiInputBase-root': { height: 38 } } as const

/** The inventory the targets are picked from, read once and only when `needed`. */
export function useScopeInventory(needed: boolean): unknown {
  const [inventory, setInventory] = useState<unknown>(null)

  useEffect(() => {
    if (!needed || inventory) return
    let active = true
    fetch('/api/v1/inventory')
      .then(res => (res.ok ? res.json() : null))
      .then(body => { if (active && body) setInventory(body.data ?? body) })
      .catch(() => {})
    return () => { active = false }
  }, [needed, inventory])

  return inventory
}

interface MappingScopeFieldsProps {
  value: MappingRowExtras
  onChange: (value: Pick<MappingRowExtras, 'scope' | 'target'>) => void
  /** The scopes this row may take: a customer tenant has no node of its own. */
  types: readonly MappingScopeType[]
  inventory: unknown
  disabled?: boolean
  width: number
}

export default function MappingScopeFields({ value, onChange, types, inventory, disabled, width }: Readonly<MappingScopeFieldsProps>) {
  const t = useTranslations()
  const { scope, target = '' } = value
  const options = useMemo(() => (scope ? buildScopeOptions(inventory, scope, t) : []), [inventory, scope, t])
  const freeText = !!scope && FREE_TEXT_SCOPES.includes(scope)
  const labelOf = (id: string) => options.find(o => o.id === id)?.label ?? id

  return (
    <>
      <FormControl size='small' sx={{ width }} disabled={disabled}>
        <InputLabel shrink>{t('rbacPage.scope')}</InputLabel>
        <Select
          value={scope ?? ''}
          label={t('rbacPage.scope')}
          displayEmpty
          notched
          onChange={e => {
            const next = types.find(type => type === e.target.value)
            onChange({ scope: next, target: next ? '' : undefined })
          }}
        >
          <MenuItem value=''>{t('rbac.scopes.inherit')}</MenuItem>
          {types.map(type => (
            <MenuItem key={type} value={type}>{t(`rbac.scopes.${type}`)}</MenuItem>
          ))}
        </Select>
      </FormControl>
      {scope && (
        <Autocomplete
          key={scope}
          size='small'
          freeSolo={freeText}
          disableClearable
          disabled={disabled}
          options={options.map(o => o.id)}
          getOptionLabel={labelOf}
          // A target deleted since the save stays shown instead of blanking.
          isOptionEqualToValue={(option, current) => option === current}
          value={target}
          onChange={(_, next) => onChange({ scope, target: next })}
          onInputChange={(_, next, reason) => {
            if (freeText && reason === 'input') onChange({ scope, target: next })
          }}
          sx={{ width }}
          renderInput={params => <TextField {...params} label={t(`rbac.scopes.${scope}`)} error={!target.trim()} />}
        />
      )}
    </>
  )
}
