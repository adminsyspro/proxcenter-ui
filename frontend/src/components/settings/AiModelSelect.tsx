import type { ReactNode } from 'react'

import FormControl from '@mui/material/FormControl'
import FormHelperText from '@mui/material/FormHelperText'
import InputLabel from '@mui/material/InputLabel'
import MenuItem from '@mui/material/MenuItem'
import Select from '@mui/material/Select'

import { pickerModels } from '@/lib/ai/providerModels'

import LlmModelLabel from './LlmModelLabel'

type Props = {
  label: string
  value: string | undefined
  onChange: (model: string) => void
  /** The provider's own list; empty until it loads. */
  listed: readonly string[]
  /** Offered until the provider's list loads: [model ID, its label]. */
  fallback: ReadonlyArray<readonly [string, ReactNode]>
  /** The label of a model from the provider's list; the bare ID when omitted. */
  listedLabel?: (model: string) => ReactNode
  helperText?: ReactNode
  /** Suffix of the saved model when the provider no longer lists it. */
  notOfferedLabel: string
  /** Shown in place of `helperText` when the provider no longer lists the saved model. */
  notOfferedHelp: string
}

/**
 * The model picker of one AI provider.
 *
 * The saved model stays selectable even when no option carries it, so the
 * field never renders blank, and once the provider's list has loaded without
 * it the field says so: requests to a retired model fail (#1606).
 */
export default function AiModelSelect({
  label,
  value,
  onChange,
  listed,
  fallback,
  listedLabel,
  helperText,
  notOfferedLabel,
  notOfferedHelp,
}: Props) {
  const fromProvider = listed.length > 0
  const fallbackLabels = new Map(fallback)
  const { models, missing } = pickerModels(fromProvider ? listed : fallback.map(([model]) => model), value, fromProvider)

  const labelOf = (model: string): ReactNode => {
    if (missing && model === value) return `${model} (${notOfferedLabel})`
    if (fromProvider) return listedLabel?.(model)

    return fallbackLabels.get(model)
  }

  return (
    <FormControl fullWidth sx={{ mb: 2 }} error={missing}>
      <InputLabel>{label}</InputLabel>
      <Select value={value ?? ''} label={label} onChange={e => onChange(String(e.target.value))}>
        {models.map(model => (
          <MenuItem key={model} value={model}>
            <LlmModelLabel model={model}>{labelOf(model)}</LlmModelLabel>
          </MenuItem>
        ))}
      </Select>
      {missing ? <FormHelperText>{notOfferedHelp}</FormHelperText> : helperText && <FormHelperText>{helperText}</FormHelperText>}
    </FormControl>
  )
}
