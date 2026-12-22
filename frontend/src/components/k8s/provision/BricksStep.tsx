'use client'
import { Box, Checkbox, FormControlLabel, MenuItem, Stack, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import type { WizardBricks } from '@/lib/k8s/provision/types'
import { multiSelectValue } from '@/lib/k8s/infra/selectValue'
import { StorageOptionContent, type StorageUsage } from './StorageOptionContent'

/**
 * The infrastructure bricks of the cluster being deployed: the Proxmox CSI
 * driver (ticked by default, the VMs' storage when none is picked) and
 * MetalLB with its range. They install once the cluster is registered.
 */
export function BricksStep({ bricks, onChange, storages, vmDatastore, distro }: {
  bricks: WizardBricks
  onChange: (next: WizardBricks) => void
  storages: StorageUsage[]
  vmDatastore: string
  distro: string
}) {
  const t = useTranslations('kubernetes.provision.bricks')
  const set = (patch: Partial<WizardBricks>) => onChange({ ...bricks, ...patch })
  // No storage picked: the VMs' own is the one the class goes on.
  let picked = bricks.csiStorages
  if (picked.length === 0) picked = vmDatastore ? [vmDatastore] : []
  const k3sParts = distro === 'k3s' && (bricks.metallb || (bricks.csi && !!bricks.csiDefault))

  return (
    <Stack spacing={2}>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5 }}>
        <Box component="i" className="ri-hard-drive-3-line" sx={{ fontSize: 20, mt: 1, color: 'text.secondary' }} />
        <Stack spacing={1.5} sx={{ flex: 1, minWidth: 0 }}>
          <Box>
            <FormControlLabel control={<Checkbox checked={bricks.csi} onChange={e => set({ csi: e.target.checked })} />} label={t('csi')} />
            <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('csiHelp')}</Typography>
          </Box>
          {bricks.csi && (
            <>
              <TextField
                select
                size="small"
                fullWidth
                label={t('storages')}
                value={bricks.csiStorages}
                onChange={e => {
                  const list = multiSelectValue(e.target.value)
                  set({ csiStorages: list, csiDefault: list.includes(bricks.csiDefault) ? bricks.csiDefault : '' })
                }}
                helperText={bricks.csiStorages.length ? undefined : t('storagesHelp')}
                slotProps={{ select: { multiple: true, renderValue: v => (v as string[]).join(', ') } }}
                sx={SMALL_SELECT_SX}
              >
                {storages.map(s => <MenuItem key={s.storage} value={s.storage}><StorageOptionContent s={s} /></MenuItem>)}
              </TextField>
              <TextField select size="small" fullWidth label={t('defaultClass')} value={bricks.csiDefault} onChange={e => set({ csiDefault: e.target.value })} sx={SMALL_SELECT_SX}>
                <MenuItem value="">{t('none')}</MenuItem>
                {picked.map(name => <MenuItem key={name} value={name}><StorageOptionContent s={storages.find(s => s.storage === name) ?? { storage: name }} /></MenuItem>)}
              </TextField>
            </>
          )}
        </Stack>
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5 }}>
        <Box component="i" className="ri-route-line" sx={{ fontSize: 20, mt: 1, color: 'text.secondary' }} />
        <Stack spacing={1.5} sx={{ flex: 1, minWidth: 0 }}>
          <Box>
            <FormControlLabel control={<Checkbox checked={bricks.metallb} onChange={e => set({ metallb: e.target.checked })} />} label={t('metallb')} />
            <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('metallbHelp')}</Typography>
          </Box>
          {bricks.metallb && (
            <TextField
              size="small"
              fullWidth
              required
              label={t('range')}
              value={bricks.metallbRange}
              onChange={e => set({ metallbRange: e.target.value })}
              placeholder="10.42.0.200-10.42.0.220"
              helperText={t('rangeHelp')}
            />
          )}
        </Stack>
      </Box>

      {k3sParts && <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('k3sNote')}</Typography>}
    </Stack>
  )
}
