'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, Step, StepLabel, Stepper } from '@mui/material'
import { useTranslations } from 'next-intl'

import AppDialogTitle from '@/components/ui/AppDialogTitle'
import { useToast } from '@/contexts/ToastContext'
import { defaultNetwork } from '@/lib/ceph/deployPreflight'
import { isPoolName, POOL_MAX_SIZE } from '@/lib/ceph/poolForm'
import { cephOsdCreateUrl, cephPoolsUrl } from '@/lib/ceph/provisionClient'
import type { CephSetupStep } from '@/lib/ceph/setupProgress'
import type { CephRelease, CephRepository } from '@/lib/ceph/pvecephCommands'
import { cephCreateUrl } from '@/lib/ceph/serviceClient'
import type { CockpitConnection } from './CephCockpit'
import { useCephTask } from './hooks/useCephTask'
import { useNodesDisks } from './hooks/useNodesDisks'
import { ProvisionFailureAlert, TaskFollowing } from './provisionTask'
import { SelectRow } from './provisionUi'
import { DoneSummary, OsdStep, planOsds, PoolStep, type OsdRunState, type PoolValues } from './deploy/dataSteps'
import { ConfigStep, DoneStep, InstallStep, MonitorsStep, PreflightStep, preflightBlock, type ConfigValues, type InstallState, type Preflight } from './deploy/steps'

/*
   Deploy Ceph on a Proxmox VE cluster that runs none (ui#1450), up to a
   cluster guests can use: check the nodes, install the packages where they
   are missing (pveceph over SSH, no API for it), initialize and create the
   first monitor (PVE API), add two more monitors, create an OSD on each free
   disk (pveceph over SSH), then the first pool. Each write is followed to the
   end of its PVE task. Init flags the connection as running Ceph:
   onInitialized lets the cockpit list it at once.

   `resume` finishes the setup of a cluster left without OSD or pool: the
   wizard opens on that step, without checking or initializing again.
*/

type StepId = 'preflight' | 'install' | 'config' | 'monitors' | 'osd' | 'pool' | 'done'
const STEPS: StepId[] = ['preflight', 'install', 'config', 'monitors', 'osd', 'pool', 'done']
const RESUME_STEPS: StepId[] = ['osd', 'pool', 'done']
const POLL_MS = 3000
/** A started install whose log is still missing after this long has not run. */
const NO_LOG_AFTER_MS = 60_000

export interface CephDeployWizardProps {
  open: boolean
  /** The PVE connections without Ceph. */
  candidates: CockpitConnection[]
  initialId?: string
  onClose: () => void
  /** Ceph was initialized on this connection. */
  onInitialized: (connId: string) => void
  /** Open the cockpit on the new cluster. */
  onOpenCluster: (connId: string) => void
  /** Finish the setup of a cluster that has Ceph but no OSD or no pool yet. */
  resume?: CephSetupResume
}

export interface CephSetupResume {
  connId: string
  name: string
  step: CephSetupStep
  /** The PVE nodes of the cluster. */
  nodes: string[]
  /** Hosts already holding an OSD. */
  osdHosts: number
}

const enc = encodeURIComponent

export default function CephDeployWizard({ open, candidates, initialId, onClose, onInitialized, onOpenCluster, resume }: Readonly<CephDeployWizardProps>) {
  const t = useTranslations('cephCockpit.provision.deploy')
  const tc = useTranslations('common')
  const toast = useToast()
  const [connId, setConnId] = useState(resume?.connId ?? initialId ?? candidates[0]?.id ?? '')
  // Once initialized, the cluster leaves the candidates (it has Ceph now): keep the name it had.
  const [knownNames, setKnownNames] = useState<Record<string, string>>(() => Object.fromEntries(candidates.map(c => [c.id, c.name])))
  const listedName = candidates.find(c => c.id === connId)?.name
  if (listedName && knownNames[connId] !== listedName) setKnownNames(n => ({ ...n, [connId]: listedName }))
  const cluster = resume?.name ?? listedName ?? knownNames[connId] ?? connId
  const task = useCephTask(connId)

  const [step, setStep] = useState<StepId>(resume?.step ?? 'preflight')
  // Keyed by connection: the read of another cluster is no answer for this one (no reset inside the effect).
  const [read, setRead] = useState<{ id: string; preflight: Preflight | null; error: string | null } | null>(null)
  const preflight = read?.id === connId ? read.preflight : null
  const preflightError = read?.id === connId ? read.error : null
  const [version, setVersion] = useState<CephRelease>('tentacle')
  const [repository, setRepository] = useState<CephRepository>('no-subscription')
  const [installs, setInstalls] = useState<Record<string, InstallState>>({})
  const [config, setConfig] = useState<ConfigValues>({ node: '', network: '', clusterNetwork: '', size: '3', minSize: '2', singleCopy: false })
  const [monPicked, setMonPicked] = useState<string[]>([])
  const [monCreated, setMonCreated] = useState<string[]>([])
  const [unticked, setUnticked] = useState<Record<string, true>>({})
  const [osdDb, setOsdDb] = useState<Record<string, string>>({})
  const [osdStates, setOsdStates] = useState<Record<string, OsdRunState>>({})
  const [osdCurrent, setOsdCurrent] = useState<string | null>(null)
  // Size and min. size follow the defaults of the configure step until typed here.
  const [poolEdit, setPoolEdit] = useState<Partial<PoolValues>>({})
  const [poolMade, setPoolMade] = useState<{ name: string; storage: boolean } | null>(null)
  const alive = useRef(true)
  // Mounted again after a StrictMode or Fast Refresh unmount: the flag is set back here, not only at creation.
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const online = useMemo(() => (preflight?.nodes ?? []).filter(n => n.online), [preflight])
  const toInstall = useMemo(() => online.filter(n => n.ceph === 'absent').map(n => n.node), [online])
  const otherNodes = online.filter(n => n.node !== config.node).map(n => n.node)
  const osdNodes = useMemo(() => resume?.nodes ?? online.map(n => n.node), [resume, online])
  const diskReads = useNodesDisks(connId, osdNodes, step === 'osd')
  const plan = planOsds(osdNodes, diskReads, unticked, osdDb)
  const pendingOsds = plan.filter(p => osdStates[p.key] !== 'created')
  const createdOsds = plan.filter(p => osdStates[p.key] === 'created')
  const osdHosts = (resume?.osdHosts ?? 0) + new Set(createdOsds.map(p => p.node)).size
  const pool: PoolValues = { name: 'vm-pool', size: config.size, minSize: config.minSize, addStorage: true, ...poolEdit }

  // The check, on opening and on another cluster; a setup being finished needs none.
  useEffect(() => {
    if (!connId || resume) return
    let live = true
    fetch(`/api/v1/connections/${enc(connId)}/ceph/preflight`)
      .then(async res => {
        const json = await res.json().catch(() => ({}))
        if (!live) return
        if (!res.ok) return setRead({ id: connId, preflight: null, error: json?.error || `HTTP ${res.status}` })
        const p = json?.data as Preflight | undefined
        if (!p || !Array.isArray(p.nodes) || !Array.isArray(p.releases)) return setRead({ id: connId, preflight: null, error: t('preflight.unreadable') })
        setRead({ id: connId, preflight: p, error: null })
        setVersion(p.releases[0] ?? 'tentacle')
        const absent = p.nodes.filter(n => n.online && n.ceph === 'absent')
        setRepository(absent.length > 0 && absent.every(n => n.repository === 'enterprise') ? 'enterprise' : 'no-subscription')
        const first = p.nodes.find(n => n.online)
        setConfig(c => ({ ...c, node: first?.node ?? '', network: defaultNetwork(first?.networks ?? [], first?.address) }))
      })
      .catch((e: Error) => { if (live) setRead({ id: connId, preflight: null, error: e.message }) })
    return () => { live = false }
  }, [connId, t, resume])

  // Install progress: one read right after the start, then every 3 s while a node is still installing.
  // When each node's run was started here: a log that never shows up ends as a failure, not as an endless run.
  const startedAt = useRef<Record<string, number>>({})
  const pollInstall = useCallback((nodes: string[]) => {
    for (const n of nodes) {
      fetch(`/api/v1/connections/${enc(connId)}/nodes/${enc(n)}/ceph/install`)
        .then(r => r.json())
        .then(json => {
          const next = json?.data as InstallState | undefined
          if (!next || !alive.current) return
          let state = next
          if (next.status === 'UNKNOWN') {
            const since = startedAt.current[n]
            // A log not written yet reads UNKNOWN: right after the start the run is still coming up.
            state = since !== undefined && Date.now() - since > NO_LOG_AFTER_MS ? { status: 'FAILED', logs: t('install.noLog') } : { ...next, status: 'RUNNING' }
          }
          setInstalls(s => ({ ...s, [n]: state }))
        })
        .catch(() => {})
    }
  }, [connId, t])

  // Back in the install step (wizard reopened): an install still running on a node is followed, not started again.
  const resumed = useRef<string | null>(null)
  useEffect(() => {
    if (step !== 'install' || resumed.current === connId) return
    resumed.current = connId
    for (const n of toInstall) {
      fetch(`/api/v1/connections/${enc(connId)}/nodes/${enc(n)}/ceph/install`)
        .then(r => r.json())
        .then(json => {
          const next = json?.data as InstallState | undefined
          if (next?.status === 'RUNNING' && alive.current) setInstalls(s => (s[n] ? s : { ...s, [n]: next }))
        })
        .catch(() => {})
    }
  }, [step, connId, toInstall])

  const running = toInstall.filter(n => installs[n]?.status === 'RUNNING')
  const installing = running.length > 0 || toInstall.some(n => installs[n]?.status === 'STARTING')
  const runningKey = running.join(',')
  useEffect(() => {
    if (!runningKey) return
    const timer = setInterval(() => pollInstall(runningKey.split(',')), POLL_MS)
    return () => clearInterval(timer)
  }, [runningKey, pollInstall])

  const starting = useRef(false)
  // Each start runs pveceph over SSH (about 2.5 s a node, measured): the nodes start side by side and show it at once.
  const startInstall = async () => {
    // One start at a time: a second click would start apt twice.
    if (starting.current) return
    starting.current = true
    const targets = toInstall.filter(n => installs[n]?.status !== 'COMPLETED')
    setInstalls(s => ({ ...s, ...Object.fromEntries(targets.map(n => [n, { status: 'STARTING', logs: '' } as InstallState])) }))
    await Promise.all(targets.map(async n => {
      const res = await fetch(`/api/v1/connections/${enc(connId)}/nodes/${enc(n)}/ceph/install`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version, repository }),
      }).catch(() => null)
      const json = res ? await res.json().catch(() => ({})) : {}
      if (!alive.current) return
      if (res?.ok) startedAt.current[n] = Date.now()
      setInstalls(s => ({ ...s, [n]: res?.ok ? { status: 'RUNNING', logs: '' } : { status: 'FAILED', logs: json?.error || 'Network error' } }))
      if (res?.ok) pollInstall([n])
    }))
    starting.current = false
  }

  const initialize = async () => {
    const body = {
      node: config.node,
      network: config.network,
      ...(config.clusterNetwork ? { clusterNetwork: config.clusterNetwork } : {}),
      size: Number(config.size),
      minSize: Number(config.minSize),
      allowSingleCopy: config.minSize === '1' && config.singleCopy,
    }
    const outcome = await task.run(`/api/v1/connections/${enc(connId)}/ceph/init`, 'POST', body)
    if (!('result' in outcome)) return
    onInitialized(connId)
    setMonPicked(otherNodes.length >= 2 ? otherNodes.slice(0, 2) : [])
    setStep('monitors')
  }

  const createMonitors = async () => {
    for (const n of monPicked.filter(m => !monCreated.includes(m))) {
      for (const kind of ['mon', 'mgr'] as const) {
        const outcome = await task.run(cephCreateUrl(connId, n), 'POST', { kind })
        if (!('result' in outcome)) return
      }
      setMonCreated(c => [...c, n])
      toast.success(t('monitors.created', { node: n }))
    }
    setStep('osd')
  }

  // One OSD after the other: pveceph wipes and prepares each disk in its own task. A failure stops the run, a retry takes what is left.
  const createOsds = async () => {
    for (const p of pendingOsds) {
      setOsdCurrent(p.key)
      const body: Record<string, unknown> = { dev: p.dev, encrypted: false }
      if (p.dbDev) body.dbDev = p.dbDev
      const outcome = await task.run(cephOsdCreateUrl(connId, p.node), 'POST', body)
      if (!('result' in outcome)) {
        setOsdCurrent(null)
        if (outcome.ok === false) setOsdStates(s => ({ ...s, [p.key]: 'failed' }))
        return
      }
      setOsdStates(s => ({ ...s, [p.key]: 'created' }))
    }
    setOsdCurrent(null)
    setStep('pool')
  }

  const poolSize = Number(pool.size)
  const poolMin = Number(pool.minSize)
  const poolValid = isPoolName(pool.name) && Number.isInteger(poolSize) && poolSize >= 1 && poolSize <= POOL_MAX_SIZE
    && Number.isInteger(poolMin) && poolMin >= 1 && poolMin <= poolSize && (poolMin > 1 || config.singleCopy)
  const createPool = async () => {
    const outcome = await task.run(cephPoolsUrl(connId), 'POST', {
      name: pool.name, size: poolSize, minSize: poolMin, allowSingleCopy: poolMin === 1 && config.singleCopy, autoscale: 'on', application: 'rbd', addStorage: pool.addStorage,
    })
    if (outcome.ok !== true) return
    setPoolMade({ name: pool.name, storage: pool.addStorage })
    setStep('done')
  }

  const block = preflight ? preflightBlock(preflight) : null
  const installDone = toInstall.every(n => installs[n]?.status === 'COMPLETED')
  const configValid = !!config.node && /\//.test(config.network) && Number(config.minSize) >= 1 && Number(config.minSize) <= Number(config.size) && (config.minSize !== '1' || config.singleCopy)

  const goNext = useCallback(() => {
    if (step === 'preflight') setStep(toInstall.length > 0 ? 'install' : 'config')
    else if (step === 'install') setStep('config')
  }, [step, toInstall.length])

  const shown = resume ? RESUME_STEPS : STEPS.filter(s => s !== 'install' || toInstall.length > 0)
  const close = () => { if (!task.busy) onClose() }

  let actions: ReactNode
  if (step === 'preflight') actions = <Button variant='contained' disabled={!preflight || block !== null} onClick={goNext}>{tc('next')}</Button>
  else if (step === 'install') {
    actions = (
      <>
        {!installDone && (
          <Button
            variant='outlined'
            disabled={installing}
            startIcon={installing ? <CircularProgress size={16} /> : <i className='ri-download-2-line' />}
            onClick={() => void startInstall()}
          >
            {toInstall.some(n => installs[n]?.status === 'FAILED') ? t('install.retry') : t('install.start')}
          </Button>
        )}
        <Button variant='contained' disabled={!installDone} onClick={goNext}>{tc('next')}</Button>
      </>
    )
  } else if (step === 'config') {
    actions = (
      <Button variant='contained' disabled={!configValid || task.busy} startIcon={task.busy ? <CircularProgress size={16} /> : <i className='ri-play-line' />} onClick={() => void initialize()}>
        {t('config.init')}
      </Button>
    )
  } else if (step === 'monitors') {
    actions = (
      <>
        <Button color='inherit' disabled={task.busy} onClick={() => setStep('osd')}>{t('monitors.skip')}</Button>
        <Button variant='contained' disabled={monPicked.length === 0 || task.busy} startIcon={task.busy ? <CircularProgress size={16} /> : undefined} onClick={() => void createMonitors()}>
          {t('monitors.create')}
        </Button>
      </>
    )
  } else if (step === 'osd') {
    actions = (
      <>
        <Button color='inherit' disabled={task.busy} onClick={() => setStep('pool')}>{t('monitors.skip')}</Button>
        <Button
          variant='contained'
          disabled={pendingOsds.length === 0 || task.busy}
          startIcon={task.busy ? <CircularProgress size={16} /> : <i className='ri-add-line' />}
          onClick={() => void createOsds()}
        >
          {t('osd.create', { count: pendingOsds.length })}
        </Button>
      </>
    )
  } else if (step === 'pool') {
    actions = (
      <>
        <Button color='inherit' disabled={task.busy} onClick={() => setStep('done')}>{t('monitors.skip')}</Button>
        <Button variant='contained' disabled={!poolValid || task.busy} startIcon={task.busy ? <CircularProgress size={16} /> : <i className='ri-add-line' />} onClick={() => void createPool()}>
          {t('pool.create')}
        </Button>
      </>
    )
  } else {
    actions = <Button variant='contained' onClick={() => { onOpenCluster(connId); onClose() }}>{t('done.open')}</Button>
  }

  return (
    <>
      <Dialog open={open} onClose={close} maxWidth='md' fullWidth>
        <AppDialogTitle icon={<img src='/images/ceph-logo.svg' alt='' width={20} height={20} />} onClose={close}>
          {resume ? t('finishOn', { cluster }) : t('titleOn', { cluster })}
        </AppDialogTitle>
        <DialogContent dividers sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <Stepper activeStep={shown.indexOf(step)} alternativeLabel sx={{ pb: 2.5, borderBottom: 1, borderColor: 'divider' }}>
            {shown.map(s => <Step key={s}><StepLabel>{t(`steps.${s}`)}</StepLabel></Step>)}
          </Stepper>
          {step === 'preflight' && candidates.length > 1 && (
            <SelectRow label={t('cluster')} value={connId} options={candidates.map(c => ({ value: c.id, label: c.name }))} onChange={id => { setConnId(id); setStep('preflight'); setInstalls({}) }} />
          )}
          {step === 'preflight' && !preflight && !preflightError && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, color: 'text.secondary' }}><CircularProgress size={16} />{t('preflight.loading')}</Box>
          )}
          {preflightError && <Alert severity='error'>{preflightError}</Alert>}
          {step === 'preflight' && preflight && <PreflightStep preflight={preflight} />}
          {step === 'install' && preflight && (
            <InstallStep nodes={toInstall} releases={preflight.releases} version={version} repository={repository} states={installs} onVersion={setVersion} onRepository={setRepository} />
          )}
          {step === 'config' && (
            <ConfigStep
              nodes={online}
              values={config}
              nodeCount={online.length}
              onChange={next => setConfig(c => {
                const merged = { ...c, ...next }
                // Another first monitor: propose its network, unless one was typed.
                const proposed = (name: string) => {
                  const n = online.find(o => o.node === name)
                  return defaultNetwork(n?.networks ?? [], n?.address)
                }
                if (next.node && c.network === proposed(c.node)) {
                  merged.network = proposed(next.node)
                }
                return merged
              })}
            />
          )}
          {step === 'monitors' && (
            <MonitorsStep nodes={otherNodes} picked={monPicked} created={monCreated} onToggle={n => setMonPicked(p => (p.includes(n) ? p.filter(x => x !== n) : [...p, n]))} />
          )}
          {step === 'osd' && (
            <OsdStep
              nodes={osdNodes}
              reads={diskReads}
              unticked={unticked}
              db={osdDb}
              states={osdStates}
              current={osdCurrent}
              busy={task.busy}
              onToggle={key => setUnticked(u => {
                const next = { ...u }
                if (next[key]) delete next[key]
                else next[key] = true
                return next
              })}
              onDb={(n, dev) => setOsdDb(d => ({ ...d, [n]: dev }))}
            />
          )}
          {step === 'pool' && <PoolStep values={pool} onChange={next => setPoolEdit(e => ({ ...e, ...next }))} osdHosts={osdHosts} nameOk={isPoolName(pool.name)} />}
          {step === 'done' && <DoneStep cluster={cluster}><DoneSummary osds={createdOsds.length} osdNodes={new Set(createdOsds.map(p => p.node)).size} pool={poolMade} /></DoneStep>}
          {task.phase === 'following' && <TaskFollowing />}
          {task.failure && <ProvisionFailureAlert failure={task.failure} />}
        </DialogContent>
        <DialogActions sx={{ px: 3, py: 1.5 }}>
          <Button color='inherit' onClick={close} sx={{ mr: 'auto' }}>{tc('close')}</Button>
          {actions}
        </DialogActions>
      </Dialog>
    </>
  )
}
