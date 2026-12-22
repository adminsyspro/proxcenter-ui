'use client'

import { Fragment, useId, useState, type ReactNode } from 'react'
import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, MenuItem, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { cephReleaseLabel, type CephRelease, type CephRepository } from '@/lib/ceph/pvecephCommands'
import { FORM_LABEL_COLUMN, FormRow, NumberRow, PveGlyph, SelectRow, SettingsCard, SMALL_SELECT_SX, StepIntro } from '../provisionUi'
import type { NodeNetwork } from '@/lib/ceph/deployPreflight'
import { SshVerdictAlert, type SshVerdict } from '../provisionTask'
import { StateDot } from '../ui'

/*
   The steps of the Ceph deploy wizard (ui#1450). Each one only renders what
   the wizard holds; the calls live in CephDeployWizard.
*/

export type CephNodeStateName = 'absent' | 'installed' | 'initialized' | 'unknown'

export interface PreflightNode {
  /** IPv4 networks of the node, read from Proxmox (none for an offline node). */
  networks?: NodeNetwork[]
  node: string
  online: boolean
  address: string | null
  ceph: CephNodeStateName
  pveVersion: string | null
  repository: CephRepository
  ssh: SshVerdict | null
}

export interface Preflight {
  nodes: PreflightNode[]
  releases: CephRelease[]
}

/** STARTING: the start request is under way (pveceph over SSH), before any log exists. */
export type InstallState = { status: 'STARTING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'UNKNOWN'; logs: string }

export interface ConfigValues {
  node: string
  network: string
  clusterNetwork: string
  size: string
  minSize: string
  singleCopy: boolean
}

/** Why the wizard cannot go past the check, null when it can. */
export function preflightBlock(p: Preflight): 'initialized' | 'unknown' | 'ssh' | 'noNode' | null {
  const online = p.nodes.filter(n => n.online)
  if (online.length === 0) return 'noNode'
  if (online.some(n => n.ceph === 'initialized')) return 'initialized'
  if (online.some(n => n.ceph === 'unknown')) return 'unknown'
  if (online.some(n => n.ceph === 'absent' && n.ssh !== 'ok')) return 'ssh'
  return null
}

const STATE_DOT: Record<CephNodeStateName, 'ok' | 'warn' | 'error' | 'muted'> = { absent: 'muted', installed: 'ok', initialized: 'warn', unknown: 'error' }

/** The two choices of the install step share one width: the longer repository label decides it. */
const INSTALL_SELECT_WIDTH = 260

export function NodeName({ name, online }: Readonly<{ name: string; online: boolean }>) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
      <PveGlyph status={online ? 'online' : 'offline'} />
      <Typography component='span' variant='body2' sx={{ fontWeight: 600 }}>{name}</Typography>
    </Box>
  )
}

export function PreflightStep({ preflight }: Readonly<{ preflight: Preflight }>) {
  const t = useTranslations('cephCockpit.provision.deploy.preflight')
  const block = preflightBlock(preflight)
  const online = preflight.nodes.filter(n => n.online)
  const sshProblem = online.find(n => n.ceph === 'absent' && n.ssh !== 'ok')
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <StepIntro title={t('title')}>{t('help')}</StepIntro>
      <Table size='small' sx={{ '& td, & th': { px: 1.25, whiteSpace: 'nowrap' } }}>
        <TableHead>
          <TableRow sx={{ '& th': { fontSize: 11, fontWeight: 600, textTransform: 'uppercase', color: 'text.secondary' } }}>
            <TableCell>{t('node')}</TableCell>
            <TableCell>{t('version')}</TableCell>
            <TableCell>{t('ceph')}</TableCell>
            <TableCell>{t('ssh')}</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {preflight.nodes.map(n => (
            <TableRow key={n.node} data-testid='preflight-node'>
              <TableCell><NodeName name={n.node} online={n.online} /></TableCell>
              <TableCell><Typography variant='body2'>{n.pveVersion ?? '–'}</Typography></TableCell>
              <TableCell>
                {n.online ? (
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                    <StateDot state={STATE_DOT[n.ceph]} size={7} />
                    <Typography variant='body2'>{t(`states.${n.ceph}`)}</Typography>
                  </Box>
                ) : <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('offline')}</Typography>}
              </TableCell>
              <TableCell><Typography variant='body2' sx={{ color: n.ssh === 'ok' ? 'text.primary' : 'text.secondary' }}>{n.ssh ? t(`sshStates.${n.ssh}`) : '–'}</Typography></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {block === 'initialized' && <Alert severity='info'>{t('alreadyInitialized')}</Alert>}
      {block === 'unknown' && <Alert severity='error'>{t('unknownState')}</Alert>}
      {block === 'noNode' && <Alert severity='error'>{t('noNode')}</Alert>}
      {block === 'ssh' && sshProblem && <SshVerdictAlert verdict={sshProblem.ssh} />}
      {block === null && online.length < 3 && <Alert severity='warning'>{t('fewNodes', { count: online.length })}</Alert>}
      {block === null && preflight.nodes.some(n => !n.online) && <Alert severity='warning'>{t('offlineLeftOut')}</Alert>}
    </Box>
  )
}

const INSTALL_DOT: Record<InstallState['status'], 'ok' | 'error' | 'muted'> = { COMPLETED: 'ok', FAILED: 'error', STARTING: 'muted', RUNNING: 'muted', UNKNOWN: 'muted' }

function InstallStatus({ state }: Readonly<{ state: InstallState | undefined }>) {
  const t = useTranslations('cephCockpit.provision.deploy.install')
  const running = state?.status === 'STARTING' || state?.status === 'RUNNING' || state?.status === 'UNKNOWN'
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
      {running ? <CircularProgress size={11} thickness={6} /> : <StateDot state={state ? INSTALL_DOT[state.status] : 'muted'} size={7} />}
      <Typography variant='body2' sx={{ color: state?.status === 'FAILED' ? 'error.main' : 'text.primary' }}>
        {state ? t(`status.${state.status}`) : t('status.waiting')}
      </Typography>
    </Box>
  )
}

export function InstallStep({ nodes, releases, version, repository, states, onVersion, onRepository }: Readonly<{
  nodes: string[]
  releases: CephRelease[]
  version: CephRelease
  repository: CephRepository
  states: Record<string, InstallState>
  onVersion: (v: CephRelease) => void
  onRepository: (r: CephRepository) => void
}>) {
  const t = useTranslations('cephCockpit.provision.deploy.install')
  const tp = useTranslations('cephCockpit.provision.deploy.preflight')
  const [openLog, setOpenLog] = useState<string | null>(null)
  const started = Object.keys(states).length > 0
  const failed = nodes.some(n => states[n]?.status === 'FAILED')
  const locked = started && !failed
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <StepIntro title={t('title')}>{t('help', { count: nodes.length })}</StepIntro>
      <SettingsCard>
        <SelectRow<CephRelease> label={t('version')} value={version} options={releases.map(r => ({ value: r, label: cephReleaseLabel(r) }))} onChange={onVersion} disabled={locked} width={INSTALL_SELECT_WIDTH} />
        <SelectRow<CephRepository>
          label={t('repository')}
          value={repository}
          options={(['enterprise', 'no-subscription', 'manual'] as const).map(r => ({ value: r, label: t(`repositories.${r}`) }))}
          onChange={onRepository}
          disabled={locked}
          width={INSTALL_SELECT_WIDTH}
        />
      </SettingsCard>
      {/* The status column starts where the two choices above do: label column + gap of FormRow. */}
      <Table
        size='small'
        sx={{
          '& td, & th': { px: 1.25, whiteSpace: 'nowrap' },
          '& td:first-of-type, & th:first-of-type': { pl: 0, boxSizing: 'border-box', width: FORM_LABEL_COLUMN + 16 },
          '& td:nth-of-type(2), & th:nth-of-type(2)': { pl: 0 },
        }}
      >
        <TableHead>
          <TableRow sx={{ '& th': { fontSize: 11, fontWeight: 600, textTransform: 'uppercase', color: 'text.secondary' } }}>
            <TableCell>{tp('node')}</TableCell>
            <TableCell>{t('column')}</TableCell>
            <TableCell />
          </TableRow>
        </TableHead>
        <TableBody>
          {nodes.map(n => {
            const s = states[n]
            return (
              <Fragment key={n}>
                <TableRow data-testid='install-node' sx={openLog === n ? { '& td': { borderBottom: 0 } } : undefined}>
                  <TableCell><NodeName name={n} online /></TableCell>
                  <TableCell><InstallStatus state={s} /></TableCell>
                  <TableCell align='right' sx={{ py: 0 }}>
                    {s?.logs && (
                      <Button size='small' color='inherit' onClick={() => setOpenLog(openLog === n ? null : n)} endIcon={<i className={openLog === n ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />}>
                        {t('log')}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
                {openLog === n && s?.logs && (
                  <TableRow>
                    <TableCell colSpan={3} sx={{ pt: 0 }}>
                      <Box component='pre' sx={{ m: 0, p: 1, maxHeight: 200, overflow: 'auto', fontFamily: 'monospace', fontSize: 12, bgcolor: 'action.hover', borderRadius: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {s.logs}
                      </Box>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            )
          })}
        </TableBody>
      </Table>
      {failed && <Alert severity='error'>{t('reposHint')}</Alert>}
    </Box>
  )
}

const NETWORK_WIDTH = 340

/**
 * A network picked among the node's own, as Proxmox VE's Ceph dialog offers
 * them: the network, then its interface and the node's address on it.
 * `emptyLabel` adds a first choice for "none" (the cluster network).
 */
function NetworkRow({ label, value, networks, onChange, emptyLabel }: Readonly<{
  label: string
  value: string
  networks: NodeNetwork[]
  onChange: (network: string) => void
  emptyLabel?: string
}>) {
  const labelId = useId()
  // A value Proxmox does not list (typed before, another node's) stays shown rather than blank.
  const extra = value && !networks.some(n => n.network === value) ? [value] : []
  return (
    <FormRow label={label} labelId={labelId}>
      <TextField
        select
        size='small'
        value={value}
        onChange={e => onChange(e.target.value)}
        slotProps={{ select: { displayEmpty: true, labelId, SelectDisplayProps: { 'aria-labelledby': labelId } as object } }}
        sx={{ width: NETWORK_WIDTH, ...SMALL_SELECT_SX }}
      >
        {emptyLabel !== undefined && <MenuItem value=''>{emptyLabel}</MenuItem>}
        {extra.map(v => <MenuItem key={v} value={v}>{v}</MenuItem>)}
        {networks.map(n => (
          <MenuItem key={n.network} value={n.network}>
            <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
              <i className={n.type === 'bridge' ? 'ri-git-branch-line' : 'ri-router-line'} style={{ fontSize: 15, opacity: 0.7 }} aria-hidden />
              <span>{n.network}</span>
              <Typography component='span' variant='caption' sx={{ color: 'text.secondary' }} noWrap>{`${n.iface} · ${n.address}`}</Typography>
            </Box>
          </MenuItem>
        ))}
      </TextField>
    </FormRow>
  )
}

export function ConfigStep({ nodes, values, onChange, nodeCount }: Readonly<{
  nodes: PreflightNode[]
  values: ConfigValues
  onChange: (next: Partial<ConfigValues>) => void
  nodeCount: number
}>) {
  const t = useTranslations('cephCockpit.provision.deploy.config')
  const tp = useTranslations('cephCockpit.provision.pool')
  const networkId = useId()
  const clusterId = useId()
  const networks = nodes.find(n => n.node === values.node)?.networks ?? []
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <StepIntro title={t('title')}>{t('help')}</StepIntro>
      <SettingsCard>
        <SelectRow label={t('monNode')} value={values.node} options={nodes.map(n => ({ value: n.node, label: n.node, icon: <PveGlyph status='online' /> }))} onChange={node => onChange({ node })} width={NETWORK_WIDTH} />
        {networks.length > 0 ? (
          <>
            <NetworkRow label={t('network')} value={values.network} networks={networks} onChange={network => onChange({ network })} />
            <NetworkRow label={t('clusterNetwork')} value={values.clusterNetwork} networks={networks} onChange={clusterNetwork => onChange({ clusterNetwork })} emptyLabel={t('clusterNetworkSame')} />
          </>
        ) : (
          // No IPv4 network read from Proxmox for this node: typed by hand.
          <>
            <FormRow label={t('network')} htmlFor={networkId}>
              <TextField id={networkId} size='small' value={values.network} onChange={e => onChange({ network: e.target.value.trim() })} placeholder='10.0.0.0/24' sx={{ width: NETWORK_WIDTH }} />
            </FormRow>
            <FormRow label={t('clusterNetwork')} htmlFor={clusterId}>
              <TextField id={clusterId} size='small' value={values.clusterNetwork} onChange={e => onChange({ clusterNetwork: e.target.value.trim() })} placeholder={t('clusterNetworkNone')} sx={{ width: NETWORK_WIDTH }} />
            </FormRow>
          </>
        )}
        <NumberRow label={t('size')} value={values.size} onChange={size => onChange({ size })} min={1} max={7} />
        <NumberRow label={t('minSize')} value={values.minSize} onChange={minSize => onChange({ minSize })} min={1} max={7} />
        {values.minSize === '1' && (
          <FormRow label=''>
            <FormControlLabel
              control={<Checkbox size='small' checked={values.singleCopy} onChange={e => onChange({ singleCopy: e.target.checked })} />}
              label={<Typography variant='body2'>{tp('singleCopy')}</Typography>}
            />
          </FormRow>
        )}
      </SettingsCard>
      {nodeCount < 3 && <Alert severity='warning'>{t('fewNodes')}</Alert>}
    </Box>
  )
}

export function MonitorsStep({ nodes, picked, onToggle, created }: Readonly<{
  nodes: string[]
  picked: string[]
  onToggle: (node: string) => void
  created: string[]
}>) {
  const t = useTranslations('cephCockpit.provision.deploy.monitors')
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <StepIntro title={t('title')}>{nodes.length > 0 ? t('help') : t('none')}</StepIntro>
      {nodes.length > 0 && (
        <SettingsCard>
          {nodes.map(n => (
            <FormControlLabel
              key={n}
              control={<Checkbox size='small' checked={picked.includes(n)} disabled={created.includes(n)} onChange={() => onToggle(n)} />}
              label={(
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <NodeName name={n} online />
                  {created.includes(n) && <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('done')}</Typography>}
                </Box>
              )}
            />
          ))}
        </SettingsCard>
      )}
    </Box>
  )
}

export function DoneStep({ cluster, children }: Readonly<{ cluster: string; children: ReactNode }>) {
  const t = useTranslations('cephCockpit.provision.deploy.done')
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <img src='/images/ceph-logo.svg' alt='' width={32} height={32} />
        <Typography component='h3' variant='h5' sx={{ fontWeight: 600, color: 'text.primary' }}>{t('title', { cluster })}</Typography>
      </Box>
      {children}
    </Box>
  )
}
