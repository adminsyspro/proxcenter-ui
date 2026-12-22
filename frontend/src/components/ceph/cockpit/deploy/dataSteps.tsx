'use client'

import { useId, type ReactNode } from 'react'
import { Alert, Box, Checkbox, CircularProgress, FormControlLabel, MenuItem, Switch, TextField, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { POOL_MAX_SIZE } from '@/lib/ceph/poolForm'
import { sideDisksOf, type DiskRead } from '../hooks/useNodesDisks'
import { FORM_LABEL_COLUMN, FormRow, NumberRow, SettingsCard, SMALL_SELECT_SX, StepIntro, useDiskText } from '../provisionUi'
import { SshVerdictAlert } from '../provisionTask'
import { NodeName } from './steps'

/*
   The two last steps of the Ceph deploy wizard (ui#1450): an OSD on each free
   disk, then the first pool. Without them Ceph runs but stores nothing. The
   OSD step only lists and ticks; the creations live in CephDeployWizard.
*/

export interface PlannedOsd {
  key: string
  node: string
  dev: string
  dbDev?: string
}

export type OsdRunState = 'created' | 'failed'

export const osdKey = (node: string, dev: string) => `${node}|${dev}`

/** The DB device picked on a node, while the node still offers it. */
export function dbDeviceOf(read: DiskRead, picked: string | undefined): string {
  return picked && sideDisksOf(read).some(d => d.devpath === picked) ? picked : ''
}

/**
 * The disk offered when the DB device is ticked: one already holding the DB of
 * other OSDs, else a solid-state disk, else the last one, so the first disks
 * keep their OSD.
 */
export function defaultDbDevice(read: DiskRead): string {
  const side = sideDisksOf(read)
  if (read.state !== 'ready' || side.length === 0) return ''
  const held = read.journal.find(j => !read.disks.some(d => d.devpath === j.devpath))
  const fast = side.find(d => d.type === 'ssd' || d.type === 'nvme')
  return (held ?? fast ?? side.at(-1)!).devpath
}

/**
 * The OSDs to create, node after node: every free disk of a node pveceph may
 * run on, but the unticked ones and the one holding the DB of the others.
 */
export function planOsds(nodes: string[], reads: Record<string, DiskRead>, unticked: Record<string, true>, db: Record<string, string>): PlannedOsd[] {
  const plan: PlannedOsd[] = []
  for (const node of nodes) {
    const read = reads[node]
    if (read?.state !== 'ready' || read.ssh !== 'ok') continue
    const dbDev = dbDeviceOf(read, db[node])
    for (const d of read.disks) {
      const key = osdKey(node, d.devpath)
      if (d.devpath === dbDev || unticked[key]) continue
      plan.push({ key, node, dev: d.devpath, ...(dbDev ? { dbDev } : {}) })
    }
  }
  return plan
}

type DiskMark = 'creating' | OsdRunState

/** Where the box of a disk was: a spinner while its OSD is created, then a green tick or a red cross. */
function DiskMarkIcon({ mark }: Readonly<{ mark: DiskMark }>) {
  const t = useTranslations('cephCockpit.provision.deploy.osd')
  // In the place of the box, as large as a small checkbox of the theme: the rows keep their height, the disk names their column.
  const sx = { width: 24.5, height: 24.5, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }
  if (mark === 'creating') return <Box sx={sx}><CircularProgress size={14} aria-label={t('creating')} /></Box>
  const created = mark === 'created'
  return (
    <Box component='span' role='img' aria-label={t(mark)} sx={{ ...sx, color: created ? 'success.main' : 'error.main' }}>
      <i className={created ? 'ri-checkbox-circle-fill' : 'ri-close-circle-fill'} style={{ fontSize: 18 }} aria-hidden />
    </Box>
  )
}

function OsdNode({ node, read, unticked, db, states, current, busy, onToggle, onDb }: Readonly<{
  node: string
  read: DiskRead
  unticked: Record<string, true>
  db: string
  states: Record<string, OsdRunState>
  current: string | null
  busy: boolean
  onToggle: (key: string) => void
  onDb: (dev: string) => void
}>) {
  const t = useTranslations('cephCockpit.provision.deploy.osd')
  const to = useTranslations('cephCockpit.provision.osd')
  const diskText = useDiskText()
  const ready = read.state === 'ready'
  const canRun = ready && read.ssh === 'ok'
  const anyCreated = ready && read.disks.some(d => states[osdKey(node, d.devpath)] === 'created')
  const markOf = (key: string): DiskMark | null => {
    if (current === key) return 'creating'
    return states[key] ?? null
  }

  return (
    <Box data-testid={`osd-node-${node}`} sx={{ display: 'flex', flexDirection: 'column', gap: 0.25, py: 1, borderTop: 1, borderColor: 'divider' }}>
      <Box sx={{ mb: 3 }}><NodeName name={node} online /></Box>
      {read.state === 'loading' && <Box sx={{ pl: 3.5, py: 0.5 }}><CircularProgress size={16} /></Box>}
      {read.state === 'error' && <Typography variant='body2' color='error' sx={{ pl: 3.5 }}>{read.error}</Typography>}
      {ready && read.disks.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary', pl: 3.5 }}>{to('noFreeDisk')}</Typography>}
      {ready && read.disks.filter(d => d.devpath !== db).map(d => {
        const key = osdKey(node, d.devpath)
        const mark = markOf(key)
        const label = (
          <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}>
            <i className='ri-hard-drive-2-line' style={{ fontSize: 15, opacity: 0.7 }} aria-hidden />
            <Typography component='span' variant='body2'>{diskText(d)}</Typography>
          </Box>
        )
        return (
          <Box key={key} sx={{ display: 'flex', alignItems: 'center', pl: 2 }}>
            <FormControlLabel
              sx={{ mr: 0 }}
              control={mark
                ? <DiskMarkIcon mark={mark} />
                : <Checkbox size='small' checked={canRun && !unticked[key]} disabled={!canRun || busy} onChange={() => onToggle(key)} />}
              label={label}
            />
          </Box>
        )
      })}
      {canRun && sideDisksOf(read).length > 1 && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, pl: 2, minHeight: 38 }}>
          <FormControlLabel
            sx={{ mr: 0 }}
            control={<Checkbox size='small' checked={db !== ''} disabled={busy || anyCreated} onChange={e => onDb(e.target.checked ? defaultDbDevice(read) : '')} />}
            label={<Typography component='span' variant='body2'>{t('dbToggle')}</Typography>}
          />
          <Tooltip title={t('dbHelp')} placement='top' arrow>
            <Box component='span' tabIndex={0} aria-label={t('dbHelp')} sx={{ display: 'inline-flex', color: 'text.secondary', cursor: 'help' }}>
              <i className='ri-information-line' style={{ fontSize: 16 }} aria-hidden />
            </Box>
          </Tooltip>
          {db !== '' && (
            <TextField
              select
              size='small'
              value={db}
              disabled={busy || anyCreated}
              onChange={e => onDb(e.target.value)}
              slotProps={{ select: { SelectDisplayProps: { 'aria-label': to('dbDevice') } as object } }}
              sx={{ width: 340, ml: 1, ...SMALL_SELECT_SX }}
            >
              {sideDisksOf(read).map(d => <MenuItem key={d.devpath} value={d.devpath}>{diskText(d)}</MenuItem>)}
            </TextField>
          )}
        </Box>
      )}
      {ready && read.ssh !== 'ok' && <Box sx={{ pl: 2, pt: 0.5 }}><SshVerdictAlert verdict={read.ssh} /></Box>}
    </Box>
  )
}

export function OsdStep({ nodes, reads, unticked, db, states, current, busy, onToggle, onDb }: Readonly<{
  nodes: string[]
  reads: Record<string, DiskRead>
  unticked: Record<string, true>
  db: Record<string, string>
  states: Record<string, OsdRunState>
  current: string | null
  busy: boolean
  onToggle: (key: string) => void
  onDb: (node: string, dev: string) => void
}>) {
  const t = useTranslations('cephCockpit.provision.deploy.osd')
  const to = useTranslations('cephCockpit.provision.osd')
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column' }}>
      <Box sx={{ mb: 1.5 }}><StepIntro title={t('title')}>{t('help')}</StepIntro></Box>
      {nodes.map(n => (
        <OsdNode
          key={n}
          node={n}
          read={reads[n] ?? { state: 'loading' }}
          unticked={unticked}
          db={dbDeviceOf(reads[n] ?? { state: 'loading' }, db[n])}
          states={states}
          current={current}
          busy={busy}
          onToggle={onToggle}
          onDb={dev => onDb(n, dev)}
        />
      ))}
      <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mt: 1 }}>{to('wipeNote')}</Typography>
    </Box>
  )
}

export interface PoolValues {
  name: string
  size: string
  minSize: string
  addStorage: boolean
}

export function PoolStep({ values, onChange, osdHosts, nameOk }: Readonly<{
  values: PoolValues
  onChange: (next: Partial<PoolValues>) => void
  /** Hosts holding an OSD: a pool needs as many as its size. */
  osdHosts: number
  nameOk: boolean
}>) {
  const t = useTranslations('cephCockpit.provision.deploy.pool')
  const tp = useTranslations('cephCockpit.provision.pool')
  const nameId = useId()
  const size = Number(values.size)
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <StepIntro title={t('title')}>{t('help')}</StepIntro>
      <SettingsCard>
        <FormRow label={tp('name')} htmlFor={nameId}>
          <TextField id={nameId} size='small' value={values.name} onChange={e => onChange({ name: e.target.value.trim() })} error={!nameOk} sx={{ width: 240 }} />
        </FormRow>
        <NumberRow label={tp('size')} value={values.size} onChange={v => onChange({ size: v })} min={1} max={POOL_MAX_SIZE} />
        <NumberRow label={tp('minSize')} value={values.minSize} onChange={v => onChange({ minSize: v })} min={1} max={POOL_MAX_SIZE} />
        <FormRow label=''>
          <FormControlLabel
            control={<Switch size='small' checked={values.addStorage} onChange={e => onChange({ addStorage: e.target.checked })} />}
            label={<Typography variant='body2'>{tp('addStorage')}</Typography>}
          />
        </FormRow>
      </SettingsCard>
      <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mt: -1 }}>{tp('pgNote')}</Typography>
      {Number.isInteger(size) && osdHosts < size && <Alert severity='warning'>{t('fewHosts', { count: osdHosts, size })}</Alert>}
    </Box>
  )
}

function DoneRow({ testId, label, children }: Readonly<{ testId: string; label: string; children: ReactNode }>) {
  return (
    <Box data-testid={testId} sx={{ display: 'grid', gridTemplateColumns: `${FORM_LABEL_COLUMN}px minmax(0, 1fr)`, alignItems: 'center', columnGap: 2, minHeight: 36 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Box component='span' data-testid='done-tick' sx={{ display: 'inline-flex', color: 'success.main' }}>
          <i className='ri-checkbox-circle-fill' style={{ fontSize: 18 }} aria-hidden />
        </Box>
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>{label}</Typography>
      </Box>
      <Typography variant='body2' sx={{ fontWeight: 600 }}>{children}</Typography>
    </Box>
  )
}

/** What the wizard made, one ticked row each: the OSDs, the pool, its Proxmox VE storage. */
export function DoneSummary({ osds, osdNodes, pool }: Readonly<{ osds: number; osdNodes: number; pool: { name: string; storage: boolean } | null }>) {
  const t = useTranslations('cephCockpit.provision.deploy.done')
  if (osds === 0 && !pool) return <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('next')}</Typography>
  return (
    <SettingsCard>
      {osds > 0 && <DoneRow testId='done-osds' label={t('osdsLabel')}>{t('osdsValue', { count: osds, nodes: osdNodes })}</DoneRow>}
      {pool && <DoneRow testId='done-pool' label={t('poolLabel')}>{pool.name}</DoneRow>}
      {pool?.storage && <DoneRow testId='done-storage' label={t('storageLabel')}>{pool.name}</DoneRow>}
    </SettingsCard>
  )
}
