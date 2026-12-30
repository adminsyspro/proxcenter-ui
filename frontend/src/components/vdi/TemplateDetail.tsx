'use client'

import { useTranslations } from 'next-intl'
import { Box, Button, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { Facts, SheetHead, SheetSection } from '@/components/templates/catalogue/Sheet'
import { useSpecs } from '@/components/templates/catalogue/useSpecs'
import { GuestGlyph, NodeGlyph } from '@/components/ui/glyphs'
import GuestOsLogo from '@/components/ui/GuestOsLogo'

import BuildFailure from './BuildFailure'
import { ROWS_SX } from './OneLine'
import { sizeKey, STATE_ICONS, useSystemText, useTemplateState, type TemplateAction } from './templateParts'
import type { VdiTemplateRow } from './types'

/** The sheet of a template: what it is, how its preparation goes, and the pools made from it. */
export default function TemplateDetail({ template, actions }: { template: VdiTemplateRow; actions: TemplateAction[] }) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const specs = useSpecs()
  const systemText = useSystemText()
  const state = useTemplateState()(template)
  const { build, source, presence } = template
  const dotBorder = theme.palette.background.paper

  return (
    <Box data-testid={`vdi-template-${template.key}`}>
      <SheetHead
        logo={<GuestOsLogo guestOs={template.system} size={36} />} title={template.name} subtitle={template.note || (template.system && systemText(template.system))}
        actions={actions.map(a => (
          <Tooltip key={a.id} title={a.hint ?? ''}>
            {/* A disabled button hears no pointer. */}
            <span>
              <Button
                size='small' variant={a.id === 'pool' ? 'contained' : 'outlined'} color={a.id === 'delete' && build?.step !== 'done' ? 'error' : 'primary'}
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
      {build?.error && <Box sx={{ mt: 5, borderInlineStart: 3, borderColor: 'error.main', pl: 3.5 }}><BuildFailure build={build} /></Box>}
      {(!build || build.step === 'done') && (
        <SheetSection title={t('templates.pools')}>
          {template.pools.length === 0 ? <Typography variant='body2' sx={{ p: 4, color: 'text.secondary' }}>{t('pools.empty')}</Typography> : (
            <Table size='small' sx={{ ...ROWS_SX, minWidth: 420 }}>
              <TableHead>
                <TableRow>
                  <TableCell>{t('common.pool')}</TableCell>
                  <TableCell sx={{ width: '26%' }}>{t('pools.type')}</TableCell>
                  <TableCell sx={{ width: '24%' }}>{t('templates.size')}</TableCell>
                  <TableCell sx={{ width: '20%' }}>{t('pools.status')}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {template.pools.map(p => (
                  <TableRow key={p.id}>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
                        <i className={p.type === 'apps' ? 'ri-apps-2-line' : 'ri-macbook-line'} style={{ fontSize: 16, opacity: 0.8, flexShrink: 0 }} />
                        <Typography variant='body2' noWrap title={p.name} sx={{ fontWeight: 600 }}>{p.name}</Typography>
                      </Box>
                    </TableCell>
                    <TableCell><Typography variant='body2' noWrap>{t(p.type === 'apps' ? 'pools.types.apps' : 'pools.types.persistent')}</Typography></TableCell>
                    <TableCell><Typography variant='body2' noWrap>{t(sizeKey(p.type), { count: p.total })}</Typography></TableCell>
                    <TableCell><Typography variant='body2' noWrap>{t(p.enabled ? 'pools.enabled' : 'pools.disabled')}</Typography></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </SheetSection>
      )}
    </Box>
  )
}
