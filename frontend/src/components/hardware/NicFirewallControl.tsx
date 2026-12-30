'use client'

import { useTranslations } from 'next-intl'

import { Checkbox, FormControlLabel, Switch, Tooltip } from '@mui/material'
import type { SxProps, Theme } from '@mui/material'

import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'

interface Props {
  checked: boolean
  onChange: (checked: boolean) => void
  label: React.ReactNode
  variant?: 'checkbox' | 'switch'
  /** A NIC being created: the server turns its firewall on for a vDC tenant. */
  newNic?: boolean
  sx?: SxProps<Theme>
}

/**
 * Firewall flag of a NIC. A vDC tenant sees it read-only (#1539): the flag
 * applies the provider's rules, which the tenant does not see, so the server
 * keeps the current value and turns it on for a new NIC.
 */
export default function NicFirewallControl({ checked, onChange, label, variant = 'checkbox', newNic = false, sx }: Props) {
  const t = useTranslations()
  const locked = useIsVdcTenant()
  const value = locked && newNic ? true : checked
  const Control = variant === 'switch' ? Switch : Checkbox
  const field = (
    <FormControlLabel
      sx={sx}
      disabled={locked}
      control={<Control checked={value} onChange={(e) => onChange(e.target.checked)} size="small" />}
      label={label}
    />
  )

  if (!locked) return field

  return (
    <Tooltip title={t('hardware.firewallManagedByProvider')}>
      <span>{field}</span>
    </Tooltip>
  )
}
