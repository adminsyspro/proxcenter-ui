'use client'

import {
  Box,
  Card,
  CardContent,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  TextField,
  Typography,
  useTheme,
} from '@mui/material'

const CONSOLE_OPTIONS = [
  { value: '', label: 'Default (xterm.js)' },
  { value: 'vv', label: 'SPICE (remote-viewer)' },
  { value: 'html5', label: 'HTML5 (noVNC)' },
  { value: 'xtermjs', label: 'xterm.js' },
]

const KEYBOARD_LAYOUTS = [
  { value: '', label: 'Default' },
  { value: 'da', label: 'Danish' },
  { value: 'de', label: 'German' },
  { value: 'de-ch', label: 'German (Swiss)' },
  { value: 'en-gb', label: 'English (UK)' },
  { value: 'en-us', label: 'English (USA)' },
  { value: 'es', label: 'Spanish' },
  { value: 'fi', label: 'Finnish' },
  { value: 'fr', label: 'French' },
  { value: 'fr-be', label: 'French (Belgium)' },
  { value: 'fr-ca', label: 'French (Canada)' },
  { value: 'fr-ch', label: 'French (Swiss)' },
  { value: 'hu', label: 'Hungarian' },
  { value: 'is', label: 'Icelandic' },
  { value: 'it', label: 'Italian' },
  { value: 'ja', label: 'Japanese' },
  { value: 'lt', label: 'Lithuanian' },
  { value: 'mk', label: 'Macedonian' },
  { value: 'nl', label: 'Dutch' },
  { value: 'no', label: 'Norwegian' },
  { value: 'pl', label: 'Polish' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'pt-br', label: 'Portuguese (Brazil)' },
  { value: 'sl', label: 'Slovenian' },
  { value: 'sv', label: 'Swedish' },
  { value: 'tr', label: 'Turkish' },
]

const HA_SHUTDOWN_POLICIES = [
  { value: 'conditional', label: 'Default (conditional)' },
  { value: 'freeze', label: 'freeze' },
  { value: 'failover', label: 'failover' },
  { value: 'migrate', label: 'migrate' },
]

const MIGRATION_TYPES = [
  { value: '', label: 'Default' },
  { value: 'secure', label: 'secure' },
  { value: 'insecure', label: 'insecure' },
]

interface NetworkInterface {
  iface: string
  type: string
  active: number
  cidr?: string
  comments?: string
}

/** `10.10.10.9/24` -> `10.10.10.0/24`: PVE stores the migration and replication network as a subnet. */
export function toSubnetCidr(cidr: string): string {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim())

  if (!m) return cidr

  const prefix = Number(m[5])

  if (prefix > 32 || m.slice(1, 5).some(o => Number(o) > 255)) return cidr

  const ip = m.slice(1, 5).reduce((acc, o) => (acc * 256) + Number(o), 0)
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const net = (ip & mask) >>> 0

  return `${[24, 16, 8, 0].map(s => (net >>> s) & 255).join('.')}/${prefix}`
}

/**
 * Options of a migration/replication network select: one per interface
 * subnet, plus the configured value when no interface of the first node
 * carries it, so the select never renders blank over a saved setting.
 */
export function networkOptions(interfaces: NetworkInterface[], current: string): { value: string; label: string }[] {
  const options: { value: string; label: string }[] = []

  for (const n of interfaces) {
    const value = n.cidr ? toSubnetCidr(n.cidr) : n.iface

    if (options.some(o => o.value === value)) continue
    options.push({ value, label: `${n.iface}${n.cidr ? ` (${value})` : ''}${n.comments ? ` - ${n.comments}` : ''}` })
  }

  if (current && !options.some(o => o.value === current)) options.push({ value: current, label: current })

  return options
}

interface Props {
  consoleType: string
  keyboard: string
  language: string
  httpProxy: string
  emailFrom: string
  macPrefix: string
  maxWorkers: string
  migrationType: string
  migrationNetwork: string
  haShutdownPolicy: string
  replicationType: string
  replicationNetwork: string
  networkInterfaces: NetworkInterface[]
  onChange: (field: string, value: string) => void
  t: (key: string) => string
}

export default function GeneralSection({
  consoleType, keyboard, language, httpProxy, emailFrom, macPrefix, maxWorkers,
  migrationType, migrationNetwork, haShutdownPolicy,
  replicationType, replicationNetwork, networkInterfaces,
  onChange, t,
}: Props) {
  const theme = useTheme()

  return (
    <Card variant="outlined">
      <CardContent sx={{ p: 2 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
          <i className="ri-settings-3-line" style={{ fontSize: 18, color: theme.palette.primary.main }} />
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{t('dcSettingsGeneralTitle')}</Typography>
        </Box>
        <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>
          {t('dcSettingsGeneralDesc')}
        </Typography>

        <Box sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr', md: '1fr 1fr 1fr' },
          gap: 2,
        }}>
          <FormControl size="small" fullWidth>
            <InputLabel>{t('dcSettingsKeyboard')}</InputLabel>
            <Select value={keyboard} label={t('dcSettingsKeyboard')} onChange={e => onChange('keyboard', e.target.value)}>
              {KEYBOARD_LAYOUTS.map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </Select>
          </FormControl>

          <FormControl size="small" fullWidth>
            <InputLabel>{t('dcSettingsConsole')}</InputLabel>
            <Select value={consoleType} label={t('dcSettingsConsole')} onChange={e => onChange('console', e.target.value)}>
              {CONSOLE_OPTIONS.map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </Select>
          </FormControl>

          <TextField size="small" label={t('dcSettingsLanguage')} value={language} onChange={e => onChange('language', e.target.value)} fullWidth />
          <TextField size="small" label={t('dcSettingsHttpProxy')} value={httpProxy} onChange={e => onChange('httpProxy', e.target.value)} placeholder="http://proxy:3128" fullWidth />
          <TextField size="small" label={t('dcSettingsEmailFrom')} value={emailFrom} onChange={e => onChange('emailFrom', e.target.value)} placeholder="admin@example.com" fullWidth />
          <TextField size="small" label={t('dcSettingsMacPrefix')} value={macPrefix} onChange={e => onChange('macPrefix', e.target.value)} placeholder="BC:24:11" fullWidth />
          <TextField size="small" label={t('dcSettingsMaxWorkers')} value={maxWorkers} onChange={e => onChange('maxWorkers', e.target.value)} type="number" slotProps={{ htmlInput: { min: 1, max: 64 } }} fullWidth />

          <FormControl size="small" fullWidth>
            <InputLabel>{t('dcSettingsMigrationType')}</InputLabel>
            <Select value={migrationType} label={t('dcSettingsMigrationType')} onChange={e => onChange('migrationType', e.target.value)}>
              {MIGRATION_TYPES.map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </Select>
          </FormControl>

          <FormControl size="small" fullWidth>
            <InputLabel>{t('dcSettingsMigrationNetwork')}</InputLabel>
            <Select value={migrationNetwork} label={t('dcSettingsMigrationNetwork')} onChange={e => onChange('migrationNetwork', e.target.value)}>
              <MenuItem value="">{t('dcSettingsDefault')}</MenuItem>
              {networkOptions(networkInterfaces, migrationNetwork).map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </Select>
          </FormControl>

          <FormControl size="small" fullWidth>
            <InputLabel>{t('dcSettingsHaShutdownPolicy')}</InputLabel>
            <Select value={haShutdownPolicy} label={t('dcSettingsHaShutdownPolicy')} onChange={e => onChange('haShutdownPolicy', e.target.value)}>
              {HA_SHUTDOWN_POLICIES.map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </Select>
          </FormControl>

          <FormControl size="small" fullWidth>
            <InputLabel>{t('dcSettingsReplicationType')}</InputLabel>
            <Select value={replicationType} label={t('dcSettingsReplicationType')} onChange={e => onChange('replicationType', e.target.value)}>
              {MIGRATION_TYPES.map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </Select>
          </FormControl>

          <FormControl size="small" fullWidth>
            <InputLabel>{t('dcSettingsReplicationNetwork')}</InputLabel>
            <Select value={replicationNetwork} label={t('dcSettingsReplicationNetwork')} onChange={e => onChange('replicationNetwork', e.target.value)}>
              <MenuItem value="">{t('dcSettingsDefault')}</MenuItem>
              {networkOptions(networkInterfaces, replicationNetwork).map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
            </Select>
          </FormControl>
        </Box>
      </CardContent>
    </Card>
  )
}
