'use client'

import { useTranslations } from 'next-intl'
import { Autocomplete, Box, InputAdornment, TextField, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import GuestOsLogo from '@/components/ui/GuestOsLogo'
import { GuestGlyph } from '@/components/ui/glyphs'
import { useSWRFetch } from '@/hooks/useSWRFetch'

import { GuestCell, NodeCell } from './glyphCells'

/** A row of GET /api/v1/vms. */
export interface SourceVm { connId: string; vmid: string; node: string; name: string; type: string; status: string; template: boolean; ostype?: string | null }

/** The system Proxmox has in the settings of a VM; null when they were not read, or do not say. */
export function systemOf({ ostype }: SourceVm): 'windows' | 'linux' | 'other' | null {
  if (!ostype) return null
  // `l24` and `l26`; the types of Windows are `win...`, and `wxp`, `w2k` and the like for the old ones.
  return ostype.startsWith('l') ? 'linux' : ostype.startsWith('w') ? 'windows' : 'other'
}

/** The VMs of a cluster that a template may be made of. */
export function useSourceVms(connectionId: string) {
  const vms = useSWRFetch<{ data: { vms: SourceVm[] } }>(connectionId ? `/api/v1/vms?connId=${encodeURIComponent(connectionId)}` : null)
  return { vms, choices: (vms.data?.data?.vms ?? []).filter(v => v.connId === connectionId && v.type === 'qemu' && !v.template) }
}

interface Props {
  choices: SourceVm[]
  value: SourceVm | null
  loading?: boolean
  /** The list could not be read. */
  failed: boolean
  /** Instead of what a VM needs to be prepared. */
  help?: string
  onChange: (vm: SourceVm | null) => void
}

/** The VM a template is made of. One that is on is listed, and cannot be taken. */
export default function SourceVmField({ choices, value: source, loading, failed, help, onChange }: Props) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const systemText = (vm: SourceVm) => {
    const system = systemOf(vm)
    if (system === null) return t('templates.unknownSystem')
    return system === 'other' ? t('templates.otherSystem') : t(`templates.types.${system}`)
  }
  const systemCell = (vm: SourceVm) => (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
      <GuestOsLogo guestOs={systemOf(vm)} />
      <Typography variant='body2' noWrap title={systemText(vm)}>{systemText(vm)}</Typography>
    </Box>
  )
  const label = (vm: SourceVm) => `${vm.name} · #${vm.vmid} · ${vm.node} · ${systemText(vm)}`
  // The system is only told: the list may be minutes late on a type just corrected in Proxmox, and the server reads it.
  const isOn = (vm: SourceVm) => vm.status !== 'stopped'
  const sourceHelp = help ?? t(source && systemOf(source) === 'linux' ? 'templates.vmHelpLinux' : 'templates.vmHelp')

  return (
    <Autocomplete
      size='small' options={choices} value={source} loading={loading} noOptionsText={t('templates.noVm')}
      onChange={(_e, v) => onChange(v)}
      getOptionLabel={label}
      isOptionEqualToValue={(a, b) => a.vmid === b.vmid}
      getOptionDisabled={isOn} disabledItemsFocusable
      renderOption={({ key, ...props }, vm) => (
        <Box component='li' key={key} {...props} aria-label={isOn(vm) ? `${label(vm)} · ${t('templates.notOff')}` : label(vm)}>
          <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 22% 30%', alignItems: 'center', gap: 1.5, width: '100%' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
              <GuestCell name={vm.name} vmid={vm.vmid} power={vm.status} />
              {isOn(vm) && <Typography variant='caption' noWrap sx={{ color: 'text.secondary', flexShrink: 0 }}>{t('templates.notOff')}</Typography>}
            </Box>
            <NodeCell node={vm.node} power={vm.status} />
            {systemCell(vm)}
          </Box>
        </Box>
      )}
      renderInput={params => (
        <TextField
          {...params} label={t('templates.source')} helperText={failed ? t('templates.vmsError') : sourceHelp}
          slotProps={{
            ...params.slotProps,
            input: {
              ...params.slotProps.input,
              startAdornment: source && (
                <InputAdornment position='start' sx={{ gap: 1, ml: 0.5, mr: 0.5 }}>
                  <GuestGlyph status={source.status} dotBorder={theme.palette.background.paper} />
                  <GuestOsLogo guestOs={systemOf(source)} />
                </InputAdornment>
              ),
            },
          }}
        />
      )}
    />
  )
}
