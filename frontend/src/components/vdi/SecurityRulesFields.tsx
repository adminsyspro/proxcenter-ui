'use client'

import { useTranslations } from 'next-intl'
import { Box, Checkbox, FormControlLabel, FormGroup, Stack, Switch, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material'

import { NEW_POOL_REDIRECTIONS, redirectionsOf, WATERMARK, type Redirections, type WatermarkPart } from '@/lib/vdi/poolRules'

import type { VdiPoolRow, VdiPoolType } from './types'

export type SecurityRules = Redirections & { watermark: WatermarkPart[] }

/** Those of `pool`, or of a new one. */
export const securityOf = (pool?: VdiPoolRow | null): SecurityRules => ({ ...redirectionsOf({ ...NEW_POOL_REDIRECTIONS, ...pool }), watermark: pool?.watermark ?? [] })

/** The word of the list for the clipboard: it is what the files need too. */
export const clipboardWay = ({ clipboardToDesktop, clipboardFromDesktop }: Redirections) =>
  clipboardToDesktop && clipboardFromDesktop ? 'both' : clipboardToDesktop ? 'in' : clipboardFromDesktop ? 'out' : 'none'

/** What a watermark says until something else is asked of it. */
const NEW_WATERMARK: WatermarkPart[] = ['user', 'address', 'date']

const WAYS = [
  { way: 'in', clipboard: 'clipboardToDesktop', files: 'filesToDesktop' },
  { way: 'out', clipboard: 'clipboardFromDesktop', files: 'filesFromDesktop' },
] as const

interface Props {
  type: VdiPoolType
  /** Linux desktops, which have no printer. Null while it is not known. */
  linux: boolean | null
  value: SecurityRules
  onChange: (value: SecurityRules) => void
}

/** What may go in and out of the sessions of a pool, each way, and what is written over them. Files travel through the clipboard: they stop with it. */
export default function SecurityRulesFields({ type, linux, value, onChange }: Props) {
  const t = useTranslations('vdi')
  const heading = (way: 'in' | 'out') => t(`dialog.security.${type}.${way}`)

  const cell = (label: string, way: 'in' | 'out', key: keyof Redirections, disabled: boolean, change: (on: boolean) => Partial<Redirections>) => (
    <TableCell key={way} align='center'>
      <Switch
        size='small' checked={value[key]} disabled={disabled} onChange={e => onChange({ ...value, ...change(e.target.checked) })}
        slotProps={{ input: { 'aria-label': `${label}, ${heading(way)}` } }}
      />
    </TableCell>
  )

  return (
    <Stack spacing={2.5}>
      <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, overflowX: 'auto' }}>
        <Table size='small' sx={{ '& td, & th': { whiteSpace: 'nowrap' }, '& tr:last-child td': { borderBottom: 0 } }}>
          <TableHead>
            <TableRow>
              <TableCell>{t('dialog.security.allow')}</TableCell>
              {WAYS.map(({ way }) => <TableCell key={way} align='center'>{heading(way)}</TableCell>)}
            </TableRow>
          </TableHead>
          <TableBody>
            <TableRow>
              <TableCell>{t('dialog.security.clipboard')}</TableCell>
              {WAYS.map(({ way, clipboard, files }) => cell(t('dialog.security.clipboard'), way, clipboard, false, on => (on ? { [clipboard]: true } : { [clipboard]: false, [files]: false })))}
            </TableRow>
            <TableRow>
              <TableCell>{t('dialog.security.files')}</TableCell>
              {WAYS.map(({ way, clipboard, files }) => cell(t('dialog.security.files'), way, files, !value[clipboard], on => ({ [files]: on })))}
            </TableRow>
          </TableBody>
        </Table>
      </Box>
      <FormControlLabel
        control={<Switch size='small' checked={value.printing && !linux} disabled={linux !== false} onChange={e => onChange({ ...value, printing: e.target.checked })} />}
        label={t(linux ? 'dialog.security.printingWindows' : 'dialog.security.printing')}
      />
      <Box>
        <FormControlLabel
          control={<Switch size='small' checked={value.watermark.length > 0} onChange={e => onChange({ ...value, watermark: e.target.checked ? NEW_WATERMARK : [] })} />}
          label={t('dialog.security.watermark')} sx={{ ml: 0 }}
        />
        {value.watermark.length > 0 && (
          <FormGroup row sx={{ pl: 5, columnGap: 1 }}>
            {WATERMARK.map(part => (
              <FormControlLabel
                key={part} label={t(`dialog.security.watermarkParts.${part}`)}
                control={<Checkbox size='small' checked={value.watermark.includes(part)} onChange={e => onChange({ ...value, watermark: WATERMARK.filter(p => (p === part ? e.target.checked : value.watermark.includes(p))) })} />}
              />
            ))}
          </FormGroup>
        )}
      </Box>
      <Typography variant='caption' color='text.secondary'>{t('dialog.security.next')}</Typography>
    </Stack>
  )
}
