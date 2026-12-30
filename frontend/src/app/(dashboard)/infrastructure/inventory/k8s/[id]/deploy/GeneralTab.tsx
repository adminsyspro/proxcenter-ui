'use client'
import { useTranslations } from 'next-intl'
import { MAX_REPLICAS, NAME_MAX, singleReplica } from '@/lib/k8s/forms/deployment'
import { SelectRow, TabPanel, TextRow, withCurrent } from './fields'
import { LockedNote } from './LockedNote'
import type { TabProps } from './types'

/** The application itself: its name, where it goes, its image, how many of it. */
export function GeneralTab({ form, set, err, options, edit, locks, namespaces, onEditYaml }: TabProps & { namespaces: string[] }) {
  const t = useTranslations('kubernetes.deployForm')
  const pullSecrets = withCurrent((options?.namespace?.pullSecrets ?? []).map(s => ({ value: s, label: s })), form.pullSecret)
  const oneReplica = !edit && singleReplica(form)
  return (
    <TabPanel testId='deploy-tab-general'>
      {edit && locks && (locks.containers > 1 || locks.initContainers > 0) && (
        <LockedNote text={t('lock.containers')} onEditYaml={onEditYaml} />
      )}
      <TextRow icon='ri-price-tag-line' label={t('name')} value={form.name} onChange={v => set({ name: v.trim().toLowerCase() })} disabled={edit} error={err('name')} help={edit ? null : t('nameHelp')} maxLength={NAME_MAX} autoFocus={!edit} />
      <SelectRow icon='ri-stack-line' label={t('namespace')} value={form.namespace} onChange={v => set({ namespace: v })} disabled={edit} error={err('namespace')} choices={withCurrent(namespaces.map(n => ({ value: n, label: n })), form.namespace)} />
      <TextRow icon='ri-box-3-line' label={t('image')} value={form.image} onChange={v => set({ image: v.trim() })} error={err('image')} help={t('imageHelp')} placeholder='nginx:1.29' />
      {locks?.pullSecret
        ? <LockedNote text={t('lock.pullSecret')} onEditYaml={onEditYaml} />
        : <SelectRow icon='ri-key-2-line' label={t('pullSecret')} value={form.pullSecret} onChange={v => set({ pullSecret: v })} error={err('pullSecret')} choices={pullSecrets} empty={t('pullSecretNone')} help={t('pullSecretHelp')} />}
      <TextRow
        icon='ri-file-copy-2-line' label={t('replicas')} value={oneReplica ? '1' : form.replicas} onChange={v => set({ replicas: v.trim() })} disabled={oneReplica}
        error={oneReplica ? null : err('replicas')} help={oneReplica ? t('replicasOne') : t('replicasHelp', { max: MAX_REPLICAS })} type='number' width={140}
      />
    </TabPanel>
  )
}
