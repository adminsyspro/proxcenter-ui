'use client'
import { Box, Button, IconButton, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { emptyEnv, MAX_ROWS, objectNames, type EnvRow, type EnvSource } from '@/lib/k8s/forms/deployment'
import type { KeyedObject } from '@/lib/k8s/forms/options'
import { Hint, SmallSelect, TabPanel } from './fields'
import { LockedNote } from './LockedNote'
import type { TabProps } from './types'

/** A name among those of the namespace, or typed when the list is not there (not read yet, or cut). */
function NamePicker({ label, placeholder, value, onChange, names, error, width }: {
  /** What the control is, in full, for assistive technology; `placeholder` is what an empty one shows. */
  label: string; placeholder: string; value: string; onChange: (v: string) => void; names: string[] | null; error: boolean; width: number
}) {
  if (names && (names.length > 0 || !value)) {
    return <SmallSelect label={label} value={value} onChange={onChange} choices={[...new Set([...names, ...(value ? [value] : [])])].map(n => ({ value: n, label: n }))} empty={placeholder} error={error} width={width} />
  }
  return <TextField size='small' sx={{ width }} placeholder={placeholder} value={value} onChange={e => onChange(e.target.value.trim())} error={error} slotProps={{ htmlInput: { 'aria-label': label } }} />
}

function Row({ row, index, change, remove, err, sources, configMaps, secrets }: {
  row: EnvRow; index: number; change: (patch: Partial<EnvRow>) => void; remove: () => void; err: TabProps['err']
  sources: EnvSource[]; configMaps: KeyedObject[] | null; secrets: KeyedObject[] | null
}) {
  const t = useTranslations('kubernetes.deployForm')
  const n = index + 1
  const objects = row.source === 'configMap' ? configMaps : secrets
  const keys = objects?.find(o => o.name === row.ref)?.keys ?? null
  const problem = err(`env.${index}.name`) ?? err(`env.${index}.ref`) ?? err(`env.${index}.key`) ?? err(`env.${index}.value`)
  return (
    <Box>
      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
        <TextField size='small' sx={{ width: 200 }} placeholder={t('env.name')} value={row.name} onChange={e => change({ name: e.target.value.trim() })} error={!!err(`env.${index}.name`)} slotProps={{ htmlInput: { 'aria-label': t('env.nameOf', { n }) } }} />
        <SmallSelect label={t('env.sourceOf', { n })} value={row.source} onChange={v => change({ source: v as EnvSource, value: '', ref: '', key: '' })} choices={sources.map(s => ({ value: s, label: t(`env.source.${s}`) }))} width={170} />
        {row.source === 'value' && (
          <TextField size='small' sx={{ flex: 1 }} placeholder={t('env.value')} value={row.value} onChange={e => change({ value: e.target.value })} slotProps={{ htmlInput: { 'aria-label': t('env.valueOf', { n }) } }} />
        )}
        {row.source === 'newSecret' && (
          <TextField size='small' sx={{ flex: 1 }} type='password' autoComplete='new-password' placeholder={t('env.secretValue')} value={row.value} onChange={e => change({ value: e.target.value })} error={!!err(`env.${index}.value`)} slotProps={{ htmlInput: { 'aria-label': t('env.valueOf', { n }) } }} />
        )}
        {(row.source === 'configMap' || row.source === 'secret') && (
          <>
            <NamePicker label={t(`env.objectOf.${row.source}`, { n })} placeholder={t(`env.object.${row.source}`)} value={row.ref} onChange={v => change({ ref: v, key: '' })} names={objects?.map(o => o.name) ?? null} error={!!err(`env.${index}.ref`)} width={190} />
            <NamePicker label={t('env.keyOf', { n })} placeholder={t('env.key')} value={row.key} onChange={v => change({ key: v })} names={keys} error={!!err(`env.${index}.key`)} width={170} />
          </>
        )}
        <IconButton size='small' aria-label={t('env.remove', { n })} onClick={remove} sx={{ ml: 'auto' }}>
          <i className='ri-close-line' style={{ fontSize: 16 }} />
        </IconButton>
      </Box>
      <Hint text={problem} error indent={false} />
    </Box>
  )
}

/** The variables of the container: typed here, read from a ConfigMap or a Secret, or kept in a Secret the form creates. */
export function EnvironmentTab({ form, set, err, options, edit, locks, onEditYaml }: TabProps) {
  const t = useTranslations('kubernetes.deployForm')
  if (locks?.env) return <TabPanel testId='deploy-tab-environment'><LockedNote text={t('lock.env')} onEditYaml={onEditYaml} /></TabPanel>
  // An edit writes the Deployment alone: no new Secret there.
  const sources: EnvSource[] = edit ? ['value', 'configMap', 'secret'] : ['value', 'configMap', 'secret', 'newSecret']
  const ns = options?.namespace
  // A list that was cut may miss the object wanted: its name is typed then.
  const lists = ns && !ns.truncated ? { configMaps: ns.configMaps, secrets: ns.secrets } : { configMaps: null, secrets: null }
  const createsSecret = form.env.some(e => e.source === 'newSecret')
  return (
    <TabPanel testId='deploy-tab-environment'>
      <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('env.intro')}</Typography>
      <Box data-testid='deploy-env' sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {form.env.map((row, i) => (
          <Row
            key={i} row={row} index={i} err={err} sources={sources} configMaps={lists.configMaps} secrets={lists.secrets}
            change={patch => set({ env: form.env.map((e, j) => (j === i ? { ...e, ...patch } : e)) })}
            remove={() => set({ env: form.env.filter((_, j) => j !== i) })}
          />
        ))}
        <Box>
          <Button size='small' startIcon={<i className='ri-add-line' />} disabled={form.env.length >= MAX_ROWS} onClick={() => set({ env: [...form.env, emptyEnv()] })}>{t('env.add')}</Button>
        </Box>
      </Box>
      <Hint text={err('env')} error indent={false} />
      {createsSecret && <Typography variant='caption' sx={{ color: 'text.secondary' }} data-testid='deploy-new-secret'>{t('env.newSecretNote', { name: objectNames(form.name.trim() || t('env.appName')).secret })}</Typography>}
    </TabPanel>
  )
}
