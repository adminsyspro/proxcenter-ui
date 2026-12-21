'use client'

import { useState } from 'react'
import { Autocomplete, Chip, TextField } from '@mui/material'
import { isValidIPv4, parseDnsServers } from '@/lib/k8s/provision/validate'

const SEPARATOR = /[\s,]/

/**
 * The wizard's DNS servers as badges (ui#1618): an address typed then Enter
 * becomes a badge, its cross or Backspace takes it away. A comma or a space
 * after an address does the same, a pasted list is split, and an address left
 * typed when the field loses focus is kept. A badge that is not an IPv4
 * address shows in the error colour; the wizard names it under the field.
 */
export function DnsServersField({ label, help, error, value, onChange }: Readonly<{
  label: string
  help: string
  error?: string
  value: string[]
  onChange: (servers: string[]) => void
}>) {
  const [input, setInput] = useState('')

  const commit = (entries: string[]) => {
    onChange([...new Set(entries.flatMap(parseDnsServers))])
    setInput('')
  }

  return (
    <Autocomplete
      multiple
      freeSolo
      autoSelect
      size="small"
      options={[]}
      value={value}
      inputValue={input}
      onChange={(_e, next) => commit(next)}
      onInputChange={(_e, next, reason) => {
        if (reason === 'reset') return setInput('')
        // A separator typed after an address adds it at once, like Enter.
        if (SEPARATOR.test(next.slice(-1)) && next.trim()) return commit([...value, next])
        setInput(next)
      }}
      sx={{ '& .MuiAutocomplete-tag': { my: 0, height: 22 } }}
      renderValue={(servers, getItemProps) => servers.map((server, index) => {
        const { key, ...itemProps } = getItemProps({ index })
        return (
          <Chip
            key={key}
            size="small"
            variant="outlined"
            color={isValidIPv4(server) ? 'default' : 'error'}
            label={server}
            {...itemProps}
          />
        )
      })}
      renderInput={params => (
        <TextField
          {...params}
          label={label}
          placeholder={value.length === 0 ? '1.1.1.1' : undefined}
          error={!!error}
          helperText={error ?? help}
        />
      )}
    />
  )
}
