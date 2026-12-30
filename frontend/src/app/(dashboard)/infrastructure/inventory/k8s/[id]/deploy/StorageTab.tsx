'use client'
import { Alert, Checkbox, FormControlLabel, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { SelectRow, TabPanel, TextRow, withCurrent } from './fields'
import { LockedNote } from './LockedNote'
import type { TabProps } from './types'

/** A persistent volume for the application: its class, size and where it is mounted. */
export function StorageTab({ form, set, err, options, edit, locks, claim, onEditYaml }: TabProps & { claim: string | null }) {
  const t = useTranslations('kubernetes.deployForm')
  const v = form.volume
  if (edit) {
    return (
      <TabPanel testId='deploy-tab-storage'>
        {locks?.volumes && <LockedNote text={t('lock.volumes')} onEditYaml={onEditYaml} />}
        {claim && <Typography variant='body2' data-testid='deploy-claim'>{t('storage.mounted', { claim, path: v.mountPath })}</Typography>}
        {!locks?.volumes && !claim && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('storage.none')}</Typography>}
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('storage.editNote')}</Typography>
      </TabPanel>
    )
  }
  const classes = options?.storageClasses ?? []
  const fallback = classes.find(c => c.isDefault)
  const chosen = classes.find(c => c.name === v.storageClass) ?? fallback
  const choices = withCurrent(classes.map(c => ({ value: c.name, label: c.proxmox ? t('storage.classProxmox', { name: c.name }) : c.name })), v.storageClass)
  const noClass = !!options && classes.length === 0
  return (
    <TabPanel testId='deploy-tab-storage'>
      <FormControlLabel
        control={<Checkbox size='small' checked={v.enabled} disabled={noClass} onChange={e => set({ volume: { ...v, enabled: e.target.checked } })} />}
        label={<Typography variant='body2'>{t('storage.enable')}</Typography>}
      />
      {noClass && <Alert severity='info'>{t('storage.noClass')}</Alert>}
      {v.enabled && (
        <>
          <SelectRow
            icon='ri-hard-drive-2-line' label={t('storage.class')} value={v.storageClass} onChange={x => set({ volume: { ...v, storageClass: x } })} error={err('volume.storageClass')}
            choices={choices} empty={fallback ? t('storage.classDefault', { name: fallback.name }) : t('storage.classClusterDefault')}
          />
          <TextRow icon='ri-ruler-line' label={t('storage.size')} value={v.size} onChange={x => set({ volume: { ...v, size: x.trim() } })} error={err('volume.size')} help={t('storage.sizeHelp')} placeholder='1Gi' width={200} />
          <TextRow icon='ri-folder-open-line' label={t('storage.mountPath')} value={v.mountPath} onChange={x => set({ volume: { ...v, mountPath: x.trim() } })} error={err('volume.mountPath')} placeholder='/data' />
          <Alert severity='info' data-testid='deploy-single-replica'>{chosen?.proxmox ? t('storage.singleProxmox') : t('storage.single')}</Alert>
        </>
      )}
    </TabPanel>
  )
}
