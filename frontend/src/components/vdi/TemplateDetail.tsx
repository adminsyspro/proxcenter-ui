'use client'

import { useTranslations } from 'next-intl'
import { Box, Button, Tooltip, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { Facts, SheetHead, SheetSection } from '@/components/templates/catalogue/Sheet'
import { useSpecs } from '@/components/templates/catalogue/useSpecs'
import { GuestGlyph, NodeGlyph } from '@/components/ui/glyphs'
import GuestOsLogo from '@/components/ui/GuestOsLogo'

import BuildFailure from './BuildFailure'
import TemplatePools, { StoppedUpdates } from './TemplatePools'
import { STATE_ICONS, useSystemText, useTemplateState, type TemplateAction } from './templateParts'
import TemplateVersions from './TemplateVersions'
import type { VdiTemplatePool, VdiTemplateRow, VdiTemplateVersion } from './types'

interface Props {
  template: VdiTemplateRow
  actions: TemplateAction[]
  onNewVersion: () => void
  onDeleteVersion: (version: VdiTemplateVersion) => void
  onUpdate: (pool: VdiTemplatePool) => void
  onCancel: (pool: VdiTemplatePool) => void
}

/** The sheet of a template: what it is, how its preparation goes, the pools made from it and its versions. */
export default function TemplateDetail({ template, actions, onNewVersion, onDeleteVersion, onUpdate, onCancel }: Props) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const specs = useSpecs()
  const systemText = useSystemText()
  const { build, source, presence, versions } = template
  const ready = template.version !== null
  // Its versions say what the next one is at.
  const state = useTemplateState()(ready ? { build: null, presence } : template)
  // Once nothing uses it any more, there is nothing left to say of a deletion that this refused.
  const failures = versions.filter(v => v.error && !(v.step === 'done' && v.error === 'template_in_use' && v.desktops === 0 && !template.pools.some(p => p.version === v.version)))
  const dotBorder = theme.palette.background.paper

  return (
    <Box data-testid={`vdi-template-${template.key}`}>
      <SheetHead
        logo={<GuestOsLogo guestOs={template.system} size={36} />} title={template.name} subtitle={template.note || template.systemName || (template.system && systemText(template.system))}
        actions={actions.map(a => (
          <Tooltip key={a.id} title={a.hint ?? ''}>
            {/* A disabled button hears no pointer. */}
            <span>
              <Button
                size='small' variant={a.id === 'pool' ? 'contained' : 'outlined'} color={a.id === 'delete' ? 'error' : 'primary'}
                startIcon={<i className={a.icon} />} disabled={a.disabled} onClick={a.run}
              >
                {a.label}
              </Button>
            </span>
          </Tooltip>
        ))}
      />
      <Facts facts={[
        !!state && { label: t('templates.state'), icon: <Box component='i' className={STATE_ICONS[state.tone][0]} sx={{ color: STATE_ICONS[state.tone][1] }} />, value: state.text, wide: true },
        { label: specs.cpuLabel, icon: 'ri-cpu-line', value: template.cpu === null ? '-' : specs.cpu(template.cpu) },
        { label: specs.memoryLabel, icon: 'ri-ram-line', value: template.memory === null ? '-' : specs.megabytes(template.memory / 1024 ** 2) },
        !!source && {
          label: t('templates.source'), wide: true, icon: <GuestGlyph status={source.power} dotBorder={dotBorder} />,
          value: <span title={`${source.name ?? ''} #${source.vmid}`.trim()}>{source.name} <Box component='span' sx={{ color: 'text.secondary', fontWeight: 400 }}>{`#${source.vmid}`}</Box></span>,
        },
        { label: t('desktops.node'), icon: <NodeGlyph status={presence === 'there' ? 'online' : undefined} dark={theme.palette.mode === 'dark'} dotBorder={dotBorder} size={16} />, value: template.node },
        { label: t('pools.location'), icon: 'ri-map-pin-line', value: template.location },
      ]} />
      {failures.map(v => (
        <Box key={v.id} sx={{ mt: 5, borderInlineStart: 3, borderColor: 'error.main', pl: 3.5 }}>
          {versions.length > 1 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('templates.version', { version: v.version })}</Typography>}
          <BuildFailure build={v} />
        </Box>
      ))}
      {(!build || ready) && (
        <SheetSection title={t('templates.pools')}><TemplatePools template={template} onUpdate={onUpdate} onCancel={onCancel} /></SheetSection>
      )}
      <StoppedUpdates pools={template.pools} />
      {ready && (
        <SheetSection
          title={t('templates.versions')}
          action={(
            <Button size='small' variant='outlined' startIcon={<i className='ri-refresh-line' />} disabled={versions.some(v => v.step !== 'done')} onClick={onNewVersion}>{t('templates.newVersion')}</Button>
          )}
        >
          <TemplateVersions template={template} onDelete={onDeleteVersion} />
        </SheetSection>
      )}
    </Box>
  )
}
