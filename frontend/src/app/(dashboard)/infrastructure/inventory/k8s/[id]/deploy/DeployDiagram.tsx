'use client'
import type { ReactNode } from 'react'
import { Box, ButtonBase, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { kindColor } from '@/lib/k8s/k8sTopologyColors'
import { quotaQuantityText } from '@/lib/k8s/quotaDetail'
import type { FormTab } from '@/lib/k8s/forms/deployment'
import type { DeploymentPart, Diagram, DiagramRef, IngressPart, PartAction, PartId, ServicePart, VolumePart } from '@/lib/k8s/forms/diagram'
import { KindIcon } from '../KindIcon'

type T = ReturnType<typeof useTranslations>

/** The colour of what applying does, as the review table draws it. */
const ACTION_COLOR: Record<PartAction, string> = { create: 'success.main', update: 'info.main', unchanged: 'text.disabled', failed: 'error.main' }
/** Widths of a box and of the Deployment's: the four boxes and three links fill the dialog's width. */
const BOX = 150
const DEPLOY_BOX = 240
const LINK = 'minmax(40px, 1fr)'
const BOX_HEIGHT = 74
/** Pods drawn at most; beyond, the last tile counts the others. */
const MAX_PODS = 5

const LABEL_SX = { fontSize: 11, fontWeight: 600, letterSpacing: '0.02em', textTransform: 'uppercase', color: 'text.secondary' } as const
const MAIN_SX = { mt: 0.5, fontSize: 13, fontWeight: 600, color: 'text.primary' } as const
const SUB_SX = { mt: 0.25, fontSize: 11.5, color: 'text.secondary', fontVariantNumeric: 'tabular-nums' } as const

function Icon({ kind, size = 14 }: { kind: string; size?: number }) {
  const k = kindByApiKind(kind)
  return <KindIcon icon={k?.icon ?? 'ri-shapes-line'} iconImg={k?.iconImg} size={size} sx={{ color: kindColor(kind) }} />
}

/** A small outlined label next to a box's kind: the Ingress class, "Proxmox" on a volume. */
function Tag({ children }: { children: ReactNode }) {
  return (
    <Box component='span' sx={{ ml: 'auto', px: 0.75, height: 17, display: 'inline-flex', alignItems: 'center', border: 1, borderColor: 'divider', borderRadius: 2, fontSize: 10.5, fontWeight: 500, textTransform: 'none', letterSpacing: 0, color: 'text.secondary', whiteSpace: 'nowrap' }}>
      {children}
    </Box>
  )
}

/** What applying does, in the words of the review (to be done, or done). */
function ActionLabel({ action, done }: { action: PartAction; done: boolean }) {
  const tYaml = useTranslations('kubernetes.yaml')
  return (
    <Typography component='span' sx={{ ml: 'auto', fontSize: 10.5, fontWeight: 600, color: ACTION_COLOR[action], whiteSpace: 'nowrap', textTransform: 'none', letterSpacing: 0 }}>
      {tYaml(`${done ? 'done' : 'will'}.${action}`)}
    </Typography>
  )
}

interface BoxProps {
  id: PartId
  kind: string
  present: boolean
  error: boolean
  selected: boolean
  tab: FormTab
  /** What the box says, read aloud with the way to its tab. */
  state: string
  onOpen?: (tab: FormTab) => void
  action?: PartAction
  done: boolean
  tag?: string
  minHeight?: number
  children: ReactNode
}

/** A part of the diagram: a box that opens its tab, or the dashed place of one to add. */
function PartBox({ id, kind, present, error, selected, tab, state, onOpen, action, done, tag, minHeight = BOX_HEIGHT, children }: BoxProps) {
  const t = useTranslations('kubernetes.deployForm.diagram')
  const tForm = useTranslations('kubernetes.deployForm')
  const title = t(`part.${id}`)
  let borderColor = 'divider'
  if (selected) borderColor = 'primary.main'
  if (error) borderColor = 'error.main'
  const frame = {
    minWidth: 0, minHeight, px: 1.25, py: 1, borderRadius: 1.5, border: 1, borderColor, borderStyle: present ? 'solid' : 'dashed',
    bgcolor: present ? 'background.paper' : 'transparent', transition: 'border-color 150ms ease-out', textAlign: 'left',
    display: 'flex', flexDirection: 'column', justifyContent: present ? 'flex-start' : 'center', alignItems: present ? 'stretch' : 'center',
  } as const
  const body = present ? (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, ...LABEL_SX }}>
        <Icon kind={kind} />
        <span>{title}</span>
        {error && <Box component='i' className='ri-error-warning-line' aria-hidden sx={{ color: 'error.main', fontSize: 14 }} />}
        {action ? <ActionLabel action={action} done={done} /> : tag && <Tag>{tag}</Tag>}
      </Box>
      {children}
    </>
  ) : (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 12.5, color: 'text.disabled' }}>
      <i className='ri-add-line' style={{ fontSize: 16 }} />{title}
    </Box>
  )
  const data = { 'data-testid': `diagram-${id}`, 'data-present': present, 'data-error': error || undefined }
  if (!onOpen) return <Box {...data} sx={frame}>{body}</Box>
  return (
    <ButtonBase
      {...data} aria-pressed={selected} onClick={() => onOpen(tab)}
      aria-label={t('open', { part: title, state: present ? state : t('absent'), tab: tForm(`tab.${tab}`) })}
      sx={{ ...frame, '&:hover': { borderColor: error ? 'error.main' : 'primary.main' }, '&.Mui-focusVisible': { borderColor: 'primary.main' } }}
    >
      {body}
    </ButtonBase>
  )
}

function Line({ children, sx }: { children: ReactNode; sx?: object }) {
  return <Typography noWrap sx={sx} title={typeof children === 'string' ? children : undefined}>{children}</Typography>
}

/** The link between two parts, with what goes along it: solid when both are there, dashed while one is to be added. */
function Link({ live, label }: { live: boolean; label: string }) {
  return (
    <Box aria-hidden sx={{ position: 'relative', height: BOX_HEIGHT, alignSelf: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <Box sx={{
        position: 'absolute', left: 0, right: '6px', top: '50%', borderTop: '1.5px', borderTopStyle: live ? 'solid' : 'dashed', borderColor: 'text.disabled', opacity: live ? 1 : 0.7,
        '&::after': { content: '""', position: 'absolute', right: '-6px', top: '-5px', border: '4.5px solid transparent', borderLeft: '6px solid', borderLeftColor: 'text.disabled' },
      }} />
      {label && (
        <Typography noWrap sx={{ position: 'relative', transform: 'translateY(-11px)', px: 0.5, fontSize: 11, color: 'text.secondary', bgcolor: 'var(--deploy-diagram-bg)', fontVariantNumeric: 'tabular-nums', maxWidth: '100%' }}>
          {label}
        </Typography>
      )}
    </Box>
  )
}

function ingressBody(p: IngressPart, t: T) {
  return (
    <>
      <Line sx={{ ...MAIN_SX, color: p.host ? 'text.primary' : 'text.secondary', fontWeight: p.host ? 600 : 500 }}>{p.host || t('anyHost')}</Line>
      <Line sx={SUB_SX}>
        {p.tls && <Box component='i' className='ri-lock-line' aria-hidden sx={{ fontSize: 12, mr: 0.5, verticalAlign: '-1px' }} />}
        {p.tls ? t('tlsPath', { path: p.path }) : t('path', { path: p.path })}
      </Line>
    </>
  )
}

function serviceBody(p: ServicePart, t: T) {
  return (
    <>
      <Line sx={MAIN_SX}>{p.type}</Line>
      <Line sx={SUB_SX}>{p.port ? t(`reach.${p.type}`, { port: p.port }) : t('noPort')}</Line>
    </>
  )
}

function volumeBody(p: VolumePart, t: T, edit: boolean) {
  if (edit) {
    return (
      <>
        <Line sx={MAIN_SX}>{p.name}</Line>
        <Line sx={SUB_SX}>{p.mountPath}</Line>
      </>
    )
  }
  return (
    <>
      <Line sx={{ ...MAIN_SX, color: p.size ? 'text.primary' : 'text.secondary' }}>{p.size || t('unsetSize')}</Line>
      <Line sx={SUB_SX}>{p.className || t('defaultClass')}</Line>
    </>
  )
}

/** The pods of the Deployment, one tile each, with a dot per probe (lit when it is set). */
function Pods({ p, t, tHealth }: { p: DeploymentPart; t: T; tHealth: T }) {
  const count = p.replicas ?? 1
  const shown = count > MAX_PODS ? MAX_PODS - 1 : count
  const probe = (type: string) => (type === 'none' ? t('probeNone') : tHealth(`kind.${type}`))
  const tip = t('probes', { readiness: probe(p.probes.readiness), liveness: probe(p.probes.liveness) })
  const dot = (on: boolean) => <Box component='span' sx={{ width: 5, height: 5, borderRadius: '50%', bgcolor: on ? 'success.main' : 'text.disabled' }} />
  return (
    <Tooltip title={tip}>
      <Box data-testid='diagram-pods' sx={{ display: 'flex', gap: 0.75, mt: 0.75, minHeight: 30, alignItems: 'center', opacity: p.replicas === null ? 0.5 : 1 }}>
        {Array.from({ length: shown }, (_, i) => `pod-${i + 1}`).map(id => (
          <Box key={id} data-testid='diagram-pod' sx={{ width: 34, height: 30, borderRadius: 1, border: 1, borderColor: 'divider', bgcolor: 'var(--deploy-diagram-bg)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '2px' }}>
            <Icon kind='pod' size={13} />
            <Box sx={{ display: 'flex', gap: '2px' }}>{dot(p.probes.readiness !== 'none')}{dot(p.probes.liveness !== 'none')}</Box>
          </Box>
        ))}
        {count > MAX_PODS && <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>{t('morePods', { count: count - shown })}</Typography>}
        {count === 0 && <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>{t('noPods')}</Typography>}
      </Box>
    </Tooltip>
  )
}

function deploymentFacts(p: DeploymentPart, t: T): string[] {
  const facts: string[] = []
  if (p.replicas !== null) facts.push(t('replicas', { count: p.replicas }))
  const requests = [p.requests.cpu, p.requests.memory].filter(Boolean).join(' · ')
  facts.push(requests || t('noRequests'))
  const limits = [p.limits.cpu, p.limits.memory].filter(Boolean).join(' · ')
  if (limits) facts.push(t('limits', { value: limits }))
  return facts
}

function RefChip({ r, action, done }: { r: DiagramRef; action?: PartAction; done: boolean }) {
  const t = useTranslations('kubernetes.deployForm.diagram')
  const tYaml = useTranslations('kubernetes.yaml')
  let note = ''
  if (action) note = tYaml(`${done ? 'done' : 'will'}.${action}`).toLowerCase()
  else if (r.created) note = t('new')
  else if (r.use === 'pull') note = t('pull')
  return (
    <Tooltip title={t(`ref.${r.kind}${r.created ? 'Created' : ''}`)}>
      <Box data-testid='diagram-ref' sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.625, height: 22, px: 1, border: 1, borderStyle: r.created ? 'dashed' : 'solid', borderColor: 'divider', borderRadius: 2.75, bgcolor: 'background.paper', fontSize: 11.5, whiteSpace: 'nowrap', maxWidth: 240 }}>
        <Icon kind={r.kind} size={13} />
        <Box component='span' sx={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.name}</Box>
        {note && <Box component='span' sx={{ ml: 0.25, color: action ? ACTION_COLOR[action] : 'text.secondary', fontWeight: action ? 600 : 400 }}>{note}</Box>}
      </Box>
    </Tooltip>
  )
}

/** Refs shown under the Deployment, at most; the others are counted. */
const MAX_REFS = 4

/**
 * The application as Kubernetes will run it, drawn from the form as it is
 * typed: the namespace and its quota, then the traffic's way through the
 * Ingress and the Service to the Deployment's pods and the volume they mount,
 * and what the pods read. A click on a box opens its tab (`onOpen`); in the
 * review, `actions` says what applying does to each object. In the app's
 * theme, orange only where the pointer or the open tab is.
 */
export function DeployDiagram({ diagram: d, edit = false, currentTab, onOpen, actions = {}, refActions = [], done = false }: {
  diagram: Diagram
  /** An existing Deployment is edited: its Service and Ingress are not drawn. */
  edit?: boolean
  /** The tab open in the form: its boxes are drawn selected. */
  currentTab?: FormTab | null
  onOpen?: (tab: FormTab) => void
  actions?: Partial<Record<PartId, PartAction>>
  /** What applying does to each ref, in the order of `diagram.refs`. */
  refActions?: (PartAction | undefined)[]
  done?: boolean
}) {
  const t = useTranslations('kubernetes.deployForm.diagram')
  const tHealth = useTranslations('kubernetes.deployForm.health')
  const selectedFor = (tab: FormTab, id: PartId) => !!currentTab && (tab === currentTab || (id === 'deployment' && ['resources', 'health', 'environment'].includes(currentTab)))
  const common = (id: PartId, p: { present: boolean; error: boolean; tab: FormTab }) => ({ id, present: p.present, error: p.error, tab: p.tab, selected: selectedFor(p.tab, id), onOpen, action: actions[id], done })

  const cells: ReactNode[] = []
  const columns: string[] = []
  const add = (node: ReactNode, width: number) => { cells.push(node); columns.push(`${width}px`) }
  const link = (live: boolean, label: string) => { cells.push(<Link key={`link-${cells.length}`} live={live} label={live ? label : ''} />); columns.push(LINK) }

  const { ingress, service, deployment, volume } = d
  if (ingress && service) {
    add(
      <PartBox key='ingress' kind='ingress' {...common('ingress', ingress)} tag={ingress.className} state={[ingress.host || t('anyHost'), ingress.className].filter(Boolean).join(', ')}>
        {ingressBody(ingress, t)}
      </PartBox>, BOX,
    )
    link(ingress.present && service.present, d.links.ingressToService)
    add(
      <PartBox key='service' kind='service' {...common('service', service)} state={[service.type, service.port].filter(Boolean).join(', ')}>
        {serviceBody(service, t)}
      </PartBox>, BOX,
    )
    link(service.present, d.links.serviceToPods)
  }
  const deploymentAt = cells.length
  const facts = deploymentFacts(deployment, t)
  const title = [deployment.name, deployment.image].filter(Boolean).join(' · ')
  add(
    <PartBox key='deployment' kind='deployment' {...common('deployment', deployment)} state={[title, ...facts].filter(Boolean).join(', ')}>
      <Line sx={{ ...MAIN_SX, color: title ? 'text.primary' : 'text.secondary', fontWeight: title ? 600 : 500 }}>{title || t('unsetDeployment')}</Line>
      <Pods p={deployment} t={t} tHealth={tHealth} />
      <Box sx={{ display: 'flex', gap: 1.25, mt: 0.75, fontSize: 11, color: 'text.secondary', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', overflow: 'hidden' }}>
        {facts.map(f => <span key={f}>{f}</span>)}
      </Box>
    </PartBox>, DEPLOY_BOX,
  )
  if (volume) {
    link(volume.present, d.links.podsToVolume)
    add(
      <PartBox key='volume' kind='pvc' {...common('volume', volume)} tag={volume.proxmox ? t('proxmox') : undefined} state={[volume.size || volume.name, volume.className].filter(Boolean).join(', ')}>
        {volumeBody(volume, t, edit)}
      </PartBox>, BOX,
    )
  }
  const grid = columns.join(' ')
  const refs = d.refs.slice(0, MAX_REFS)

  return (
    <Box
      role='group' aria-label={t('label')} data-testid='deploy-diagram'
      sx={{
        // The band is a shade off the dialog's paper, in both themes: the paper with the hover tint over it.
        '--deploy-diagram-bg': 'color-mix(in srgb, var(--mui-palette-background-paper), var(--mui-palette-text-primary) 4%)',
        bgcolor: 'var(--deploy-diagram-bg)', border: 1, borderColor: 'divider', borderRadius: 2, px: 1.75, pt: 1.25, pb: 1.5, mt: 0.5,
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 1, fontSize: 11.5, color: 'text.secondary', minWidth: 0 }}>
        <Box component='i' className='ri-stack-line' aria-hidden sx={{ fontSize: 13 }} />
        <span>{t('namespace')}</span>
        <Box component='span' sx={{ fontWeight: 600, color: 'text.primary' }} data-testid='diagram-namespace'>{d.namespace || '…'}</Box>
        {d.quota.length > 0 && (
          <Box data-testid='diagram-quota' sx={{ ml: 'auto', display: 'flex', gap: 1.5, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {d.quota.map(q => (
              <span key={q.resource}>{t(`quota.${q.measure}`, { used: quotaQuantityText(q.resource, q.used), hard: quotaQuantityText(q.resource, q.hard) })}</span>
            ))}
          </Box>
        )}
      </Box>
      <Box sx={{ display: 'grid', gridTemplateColumns: grid, alignItems: 'center' }}>
        {cells}
      </Box>
      {d.refs.length > 0 && (
        // Under the Deployment, which reads them, tied to it by a dashed line.
        <Box sx={{ display: 'grid', gridTemplateColumns: grid }}>
          <Box
            data-testid='diagram-refs'
            sx={{
              gridColumn: `${deploymentAt + 1}`, position: 'relative', pt: 1.5, display: 'flex', justifyContent: 'center', gap: 0.625, overflow: 'visible', whiteSpace: 'nowrap',
              '&::before': { content: '""', position: 'absolute', top: 0, left: '50%', height: 12, borderLeft: '1.5px dashed', borderColor: 'text.disabled' },
            }}
          >
            <Box sx={{ display: 'flex', gap: 0.625, flexWrap: 'nowrap', justifyContent: 'center', width: 'max-content' }}>
              {refs.map((r, i) => <RefChip key={`${r.kind}/${r.name}`} r={r} action={refActions[i]} done={done} />)}
              {d.refs.length > MAX_REFS && <Typography sx={{ alignSelf: 'center', fontSize: 11, color: 'text.secondary' }}>{t('more', { count: d.refs.length - MAX_REFS })}</Typography>}
            </Box>
          </Box>
        </Box>
      )}
    </Box>
  )
}
