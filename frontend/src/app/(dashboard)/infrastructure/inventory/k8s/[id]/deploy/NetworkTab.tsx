'use client'
import { Alert, Box, Button, Checkbox, FormControlLabel, IconButton, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { emptyPort, MAX_ROWS, type PortRow, type ServiceType } from '@/lib/k8s/forms/deployment'
import { Hint, SelectRow, SmallSelect, TabPanel, TextRow, withCurrent } from './fields'
import { LockedNote } from './LockedNote'
import type { TabProps } from './types'

const PROTOCOLS = [{ value: 'TCP', label: 'TCP' }, { value: 'UDP', label: 'UDP' }]

function PortRows({ form, set, err, withService }: Pick<TabProps, 'form' | 'set' | 'err'> & { withService: boolean }) {
  const t = useTranslations('kubernetes.deployForm')
  const change = (i: number, patch: Partial<PortRow>) => set({ ports: form.ports.map((p, j) => (j === i ? { ...p, ...patch } : p)) })
  return (
    <Box data-testid='deploy-ports' sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      {form.ports.map((p, i) => {
        const problem = err(`ports.${i}.containerPort`) ?? err(`ports.${i}.name`) ?? err(`ports.${i}.servicePort`)
        return (
          <Box key={i}>
            <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
              <TextField size='small' sx={{ width: 150 }} placeholder={t('network.portNumber')} value={p.containerPort} onChange={e => change(i, { containerPort: e.target.value.trim() })} error={!!err(`ports.${i}.containerPort`)} slotProps={{ htmlInput: { 'aria-label': t('network.portNumberOf', { n: i + 1 }), inputMode: 'numeric' } }} />
              <SmallSelect label={t('network.protocolOf', { n: i + 1 })} value={p.protocol} onChange={v => change(i, { protocol: v as PortRow['protocol'] })} choices={PROTOCOLS} width={100} />
              <TextField size='small' sx={{ flex: 1 }} placeholder={t('network.portName')} value={p.name} onChange={e => change(i, { name: e.target.value.trim().toLowerCase() })} error={!!err(`ports.${i}.name`)} slotProps={{ htmlInput: { 'aria-label': t('network.portNameOf', { n: i + 1 }), maxLength: 15 } }} />
              {withService && (
                <TextField size='small' sx={{ width: 170 }} placeholder={t('network.servicePort')} value={p.servicePort} onChange={e => change(i, { servicePort: e.target.value.trim() })} error={!!err(`ports.${i}.servicePort`)} slotProps={{ htmlInput: { 'aria-label': t('network.servicePortOf', { n: i + 1 }), inputMode: 'numeric' } }} />
              )}
              <IconButton size='small' aria-label={t('network.removePort', { n: i + 1 })} onClick={() => set({ ports: form.ports.filter((_, j) => j !== i) })}>
                <i className='ri-close-line' style={{ fontSize: 16 }} />
              </IconButton>
            </Box>
            <Hint text={problem} error indent={false} />
          </Box>
        )
      })}
      <Box>
        <Button size='small' startIcon={<i className='ri-add-line' />} disabled={form.ports.length >= MAX_ROWS} onClick={() => set({ ports: [...form.ports, emptyPort()] })}>{t('network.addPort')}</Button>
      </Box>
    </Box>
  )
}

/** The ports the container listens on, the Service that reaches them and the Ingress in front of it. */
export function NetworkTab({ form, set, err, options, edit, locks, memberLimited, onEditYaml }: TabProps & {
  /** The caller is a project member: the Service types are the ones its cluster lets members have. */
  memberLimited: boolean
}) {
  const t = useTranslations('kubernetes.deployForm')
  if (locks?.network) return <TabPanel testId='deploy-tab-network'><LockedNote text={t('lock.network')} onEditYaml={onEditYaml} /></TabPanel>
  const types: ServiceType[] = options?.serviceTypes ?? ['ClusterIP']
  const typeChoices = withCurrent(types.map(x => ({ value: x, label: t(`network.type.${x}`) })), form.service.type)
  const ingressClasses = options?.ingressClasses ?? []
  const defaultClass = ingressClasses.find(c => c.isDefault)
  const tlsChoices = withCurrent((options?.namespace?.tlsSecrets ?? []).map(s => ({ value: s, label: s })), form.ingress.tlsSecret)
  const ingress = form.ingress
  const noBalancer = !!options && !options.loadBalancer
  return (
    <TabPanel testId='deploy-tab-network'>
      <Box>
        <Typography variant='body2' sx={{ fontWeight: 600 }}>{t('network.ports')}</Typography>
        <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('network.portsHelp')}</Typography>
      </Box>
      <PortRows form={form} set={set} err={err} withService={!edit && form.service.enabled} />
      <Hint text={err('ports')} error indent={false} />
      {edit && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('network.editNote')}</Typography>}
      {!edit && (
        <>
          <Box sx={{ borderTop: 1, borderColor: 'divider' }} />
          <FormControlLabel
            control={<Checkbox size='small' checked={form.service.enabled} onChange={e => set({ service: { ...form.service, enabled: e.target.checked }, ...(e.target.checked ? {} : { ingress: { ...ingress, enabled: false } }) })} />}
            label={<Typography variant='body2'>{t('network.service')}</Typography>}
          />
          {form.service.enabled && (
            <>
              <SelectRow icon='ri-share-forward-line' label={t('network.serviceType')} value={form.service.type} onChange={v => set({ service: { ...form.service, type: v as ServiceType } })} error={err('service')} choices={typeChoices} help={t(`network.typeHelp.${form.service.type}`)} />
              {noBalancer && <Typography variant='caption' sx={{ color: 'text.secondary' }} data-testid='deploy-no-lb'>{t('network.noLoadBalancer')}</Typography>}
              {memberLimited && <Typography variant='caption' sx={{ color: 'text.secondary' }} data-testid='deploy-member-types'>{t('network.memberTypes')}</Typography>}
            </>
          )}
          <Box sx={{ borderTop: 1, borderColor: 'divider' }} />
          <FormControlLabel
            control={<Checkbox size='small' checked={ingress.enabled} disabled={!form.service.enabled} onChange={e => set({ ingress: { ...ingress, enabled: e.target.checked } })} />}
            label={<Typography variant='body2'>{t('network.ingress')}</Typography>}
          />
          {!form.service.enabled && <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('network.ingressNeedsService')}</Typography>}
          {ingress.enabled && options && ingressClasses.length === 0 && <Alert severity='warning'>{t('network.noIngressClass')}</Alert>}
          {ingress.enabled && (
            <>
              <SelectRow
                icon='ri-shapes-line' label={t('network.ingressClass')} value={ingress.className} onChange={v => set({ ingress: { ...ingress, className: v } })} error={err('ingress.className')}
                choices={withCurrent(ingressClasses.map(c => ({ value: c.name, label: c.name })), ingress.className)} empty={defaultClass ? t('network.ingressClassDefault', { name: defaultClass.name }) : t('network.ingressClassNone')}
              />
              <TextRow icon='ri-global-line' label={t('network.host')} value={ingress.host} onChange={v => set({ ingress: { ...ingress, host: v.trim().toLowerCase() } })} error={err('ingress.host')} help={t('network.hostHelp')} placeholder='app.example.com' />
              <TextRow icon='ri-route-line' label={t('network.path')} value={ingress.path} onChange={v => set({ ingress: { ...ingress, path: v.trim() } })} error={err('ingress.path')} help={form.ports.length > 1 ? t('network.pathHelpFirstPort') : null} />
              <SelectRow icon='ri-shield-keyhole-line' label={t('network.tlsSecret')} value={ingress.tlsSecret} onChange={v => set({ ingress: { ...ingress, tlsSecret: v } })} error={err('ingress.tlsSecret')} choices={tlsChoices} empty={t('network.tlsNone')} help={t('network.tlsHelp')} />
            </>
          )}
        </>
      )}
    </TabPanel>
  )
}
