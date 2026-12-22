'use client'

import { useId } from 'react'
import { Autocomplete, Box, Button, FormControl, IconButton, MenuItem, Select, TextField, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { SMALL_SELECT_SX } from '@/components/settings/destinations/DestinationDialogParts'
import type { Criterion, CriterionField, CriterionOp } from '@/lib/microseg/types'

import {
  CRITERION_FIELDS, CRITERION_OPS, criteriaListError, emptyCriterion, MAX_CRITERIA, MAX_CRITERION_VALUE, OS_FAMILIES, TYPE_VALUES, validateCriteria,
} from './criteriaModel'

/** The fields whose value is picked from a list, and that list. */
const VALUE_CHOICES: Partial<Record<CriterionField, readonly string[]>> = { os: OS_FAMILIES, type: TYPE_VALUES }

type Props = {
  value: Criterion[]
  onChange: (next: Criterion[]) => void
  /** The tag prefix of the policy: a `tag` value that starts with it is refused. */
  tagPrefix: string
  disabled?: boolean
  /** Names the criteria as a group (role group) when several editors share a dialog: "Rule 2" for the rules of a group. */
  groupLabel?: string
}

const ROW_SX = {
  display: 'grid',
  gridTemplateColumns: { xs: 'minmax(0, 1fr) auto', sm: '120px 150px minmax(0, 1fr) auto' },
  columnGap: 1,
  rowGap: 1,
  alignItems: 'center',
} as const

/** The value of a criterion: free text, with the OS families (and the guest types) offered as suggestions. */
function ValueField({ criterion, index, error, disabled, onChange }: { criterion: Criterion; index: number; error: boolean; disabled: boolean; onChange: (value: string) => void }) {
  const t = useTranslations('microsegPilot.rules')
  const label = t('editor.value', { n: index + 1 })
  const options: readonly string[] = VALUE_CHOICES[criterion.field] ?? []
  const input = { 'aria-label': label, maxLength: MAX_CRITERION_VALUE + 16 }
  if (options.length === 0) {
    return (
      <TextField
        size='small'
        fullWidth
        value={criterion.value}
        onChange={e => onChange(e.target.value)}
        placeholder={t('editor.valuePlaceholder')}
        disabled={disabled}
        error={error}
        slotProps={{ htmlInput: input }}
      />
    )
  }
  const describe = (option: string) => (criterion.field === 'os' ? t(`osFamily.${option}`) : t(`typeValue.${option}`))
  return (
    <Autocomplete
      freeSolo
      size='small'
      fullWidth
      disabled={disabled}
      options={options}
      inputValue={criterion.value}
      value={criterion.value}
      onInputChange={(_e, text) => onChange(text)}
      renderOption={(props, option) => {
        const { key, ...rest } = props as typeof props & { key: string }
        return <li key={key} {...rest}>{`${option} (${describe(option)})`}</li>
      }}
      renderInput={params => (
        <TextField
          {...params}
          placeholder={t('editor.valuePlaceholder')}
          error={error}
          slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, ...input } }}
        />
      )}
    />
  )
}

/**
 * The criteria of an assignment rule, one line each: field, operator, value and a remove button, then a button that
 * adds a criterion. They are AND-ed. Nothing is evaluated here, the preview of the dialog asks the orchestrator.
 */
export default function CriteriaEditor({ value, onChange, tagPrefix, disabled = false, groupLabel }: Props) {
  const t = useTranslations('microsegPilot')
  const id = useId()
  const errors = validateCriteria(value, tagPrefix)
  const listError = criteriaListError(value)

  const patch = (i: number, change: Partial<Criterion>) => onChange(value.map((c, j) => (j === i ? { ...c, ...change } : c)))
  const remove = (i: number) => onChange(value.filter((_, j) => j !== i))
  // An empty value is a missing field, not a mistake to shout about: the dialog only keeps Save disabled.
  const shown = (i: number) => (errors[i] && errors[i] !== 'rules.errors.valueRequired' ? errors[i] : null)

  return (
    <Box role={groupLabel ? 'group' : undefined} aria-label={groupLabel} sx={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
      {value.map((criterion, i) => (
        <Box key={`${id}-${i}`}>
          <Box sx={ROW_SX}>
            <FormControl size='small' fullWidth disabled={disabled}>
              <Select
                value={criterion.field}
                onChange={e => patch(i, { field: e.target.value as CriterionField })}
                inputProps={{ 'aria-label': t('rules.editor.field', { n: i + 1 }) }}
                sx={SMALL_SELECT_SX}
              >
                {CRITERION_FIELDS.map(f => <MenuItem key={f} value={f}>{t(`rules.field.${f}`)}</MenuItem>)}
              </Select>
            </FormControl>
            <FormControl size='small' fullWidth disabled={disabled}>
              <Select
                value={criterion.op}
                onChange={e => patch(i, { op: e.target.value as CriterionOp })}
                inputProps={{ 'aria-label': t('rules.editor.op', { n: i + 1 }) }}
                sx={SMALL_SELECT_SX}
              >
                {CRITERION_OPS.map(o => <MenuItem key={o} value={o}>{t(`rules.op.${o}`)}</MenuItem>)}
              </Select>
            </FormControl>
            <Box sx={{ gridColumn: { xs: '1 / -1', sm: 'auto' }, gridRow: { xs: 2, sm: 'auto' }, minWidth: 0 }}>
              <ValueField criterion={criterion} index={i} error={!!shown(i)} disabled={disabled} onChange={v => patch(i, { value: v })} />
            </Box>
            <Tooltip title={t('rules.editor.removeCriterion', { n: i + 1 })}>
              <span>
                <IconButton size='small' aria-label={t('rules.editor.removeCriterion', { n: i + 1 })} disabled={disabled || value.length <= 1} onClick={() => remove(i)}>
                  <i className='ri-close-line' />
                </IconButton>
              </span>
            </Tooltip>
          </Box>
          {shown(i) && <Typography variant='caption' color='error' sx={{ display: 'block', mt: 0.5 }}>{t(shown(i)!, { prefix: tagPrefix, max: MAX_CRITERION_VALUE })}</Typography>}
        </Box>
      ))}
      {listError && value.length > 0 && <Typography variant='caption' color='error' sx={{ display: 'block' }}>{t(listError)}</Typography>}
      <Box>
        <Button size='small' startIcon={<i className='ri-add-line' />} disabled={disabled || value.length >= MAX_CRITERIA} onClick={() => onChange([...value, emptyCriterion()])}>
          {t('rules.editor.addCriterion')}
        </Button>
      </Box>
    </Box>
  )
}
