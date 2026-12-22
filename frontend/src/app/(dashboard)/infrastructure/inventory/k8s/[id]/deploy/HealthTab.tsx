'use client'
import { Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { DeployForm, ProbeForm, ProbeType } from '@/lib/k8s/forms/deployment'
import { SelectRow, TabPanel, TextRow } from './fields'
import { LockedNote } from './LockedNote'
import type { TabProps } from './types'

const TYPES: ProbeType[] = ['none', 'http', 'tcp', 'exec']

function Probe({ which, form, set, err }: { which: 'readiness' | 'liveness' } & Pick<TabProps, 'form' | 'set' | 'err'>) {
  const t = useTranslations('kubernetes.deployForm')
  const p = form[which]
  const change = (patch: Partial<ProbeForm>) => set({ [which]: { ...p, ...patch } } as Partial<DeployForm>)
  // A probe on a port proposes the first port of the container.
  const pick = (type: ProbeType) => change({ type, ...((type === 'http' || type === 'tcp') && !p.port ? { port: form.ports[0]?.containerPort ?? '' } : {}) })
  // The heading above names the probe: the label shown is the field alone, the accessible one says both.
  const row = (key: string) => ({ label: t(`health.${key}`), ariaLabel: t('health.label', { probe: t(`health.${which}`), field: t(`health.${key}`) }) })
  return (
    <Box data-testid={`deploy-probe-${which}`} sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box>
        <Typography variant='body2' sx={{ fontWeight: 600 }}>{t(`health.${which}`)}</Typography>
        <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t(`health.${which}Help`)}</Typography>
      </Box>
      <SelectRow icon='ri-heart-pulse-line' {...row('type')} value={p.type} onChange={v => pick(v as ProbeType)} choices={TYPES.map(x => ({ value: x, label: t(`health.kind.${x}`) }))} width={260} />
      {p.type === 'http' && <TextRow icon='ri-route-line' {...row('path')} value={p.path} onChange={v => change({ path: v.trim() })} error={err(`${which}.path`)} placeholder='/healthz' />}
      {(p.type === 'http' || p.type === 'tcp') && <TextRow icon='ri-door-open-line' {...row('port')} value={p.port} onChange={v => change({ port: v.trim() })} error={err(`${which}.port`)} help={t('health.portHelp')} width={200} />}
      {p.type === 'exec' && <TextRow icon='ri-terminal-line' {...row('command')} value={p.command} onChange={v => change({ command: v })} error={err(`${which}.command`)} help={t('health.commandHelp')} placeholder='cat /tmp/ready' />}
      {p.type !== 'none' && (
        <>
          <TextRow icon='ri-hourglass-line' {...row('initialDelay')} value={p.initialDelaySeconds} onChange={v => change({ initialDelaySeconds: v.trim() })} error={err(`${which}.initialDelaySeconds`)} help={t('health.initialDelayHelp')} type='number' width={140} />
          <TextRow icon='ri-timer-line' {...row('period')} value={p.periodSeconds} onChange={v => change({ periodSeconds: v.trim() })} error={err(`${which}.periodSeconds`)} help={t('health.periodHelp')} type='number' width={140} />
        </>
      )}
    </Box>
  )
}

/** How Kubernetes tells that the application takes traffic (readiness) and that it is alive (liveness). */
export function HealthTab({ form, set, err, locks, onEditYaml }: TabProps) {
  const t = useTranslations('kubernetes.deployForm')
  if (locks?.health) return <TabPanel testId='deploy-tab-health'><LockedNote text={t('lock.health')} onEditYaml={onEditYaml} /></TabPanel>
  return (
    <TabPanel testId='deploy-tab-health'>
      <Probe which='readiness' form={form} set={set} err={err} />
      <Box sx={{ borderTop: 1, borderColor: 'divider' }} />
      <Probe which='liveness' form={form} set={set} err={err} />
    </TabPanel>
  )
}
