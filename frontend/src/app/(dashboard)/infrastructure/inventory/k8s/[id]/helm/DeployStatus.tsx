'use client'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Alert, AlertTitle, Box, Button, Tooltip, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { visuallyHidden } from '@mui/utils'
import { useLocale, useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { ProgressEvent, ProgressPod, ProgressVolume, ReleaseProgress } from '@/lib/k8s/helm/releaseProgress'
import { SHEET_ACTIONS_SX, SHEET_BODY_SX, SHEET_SX } from '../sidePanel'
import { HELM_ICON, releasePath } from './helmUi'
import { podSecurityRefusal } from './chartUi'
import { PublisherBadges } from './PublisherBadges'
import type { HelmOperation } from './useHelmOperation'
import { UninstallNotice, useUninstallThenBack } from './FailedInstall'

/** How often the pods, volumes and events of the release are read while the operation runs. */
export const PROGRESS_POLL_MS = 5_000
/** The pods listed; the others are counted. */
export const PODS_SHOWN = 5

export interface DeployStatusProps {
  clusterId: string
  op: HelmOperation
  chart: string
  version: string
  publisher?: string
  verified?: boolean
  signed?: boolean
  target: { namespace: string; release: string }
  /**
   * An upgrade: a failure leaves a deployed revision, the sheet is one click
   * away. An install: its own failed release (one failed revision) holds the
   * name and may be uninstalled before the sheet comes back; a release of
   * that name that is not its own is never offered for uninstall.
   */
  isUpgrade: boolean
  onClose: () => void
  /** Hands the release over: opens it after an install, refreshes and closes after an upgrade. */
  onOpen: () => void
  /** Back to the sheet, its values as they were typed. */
  onBack: () => void
}

const isEnded = (status: HelmOperation['status']) => status === 'succeeded' || status === 'failed' || status === 'lost'

const UNREAD_PARTS = new Set(['pods', 'volumes', 'events', 'manifest'])

function progressOf(body: any): ReleaseProgress | null {
  if (!body || !Array.isArray(body.pods) || !Array.isArray(body.volumes) || !Array.isArray(body.events)) return null
  const unread = Array.isArray(body.unread) ? body.unread.filter((p: unknown) => typeof p === 'string' && UNREAD_PARTS.has(p)) : []
  return { pods: body.pods, volumes: body.volumes, events: body.events, unread }
}

/**
 * The pods, volumes and events of the release: read at once, then every
 * PROGRESS_POLL_MS while the operation runs; once it has ended, one last read
 * and nothing after. A failed read keeps what was last known.
 */
function useReleaseProgress(clusterId: string, target: { namespace: string; release: string }, ended: boolean) {
  const [progress, setProgress] = useState<ReleaseProgress | null>(null)
  const [failed, setFailed] = useState(false)
  const url = `${releasePath(clusterId, { namespace: target.namespace, name: target.release })}/progress`
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const ac = new AbortController()
    const read = async () => {
      const res = await fetch(url, { cache: 'no-store', signal: ac.signal }).catch(() => null)
      const body = res?.ok ? await res.json().catch(() => null) : null
      if (stopped) return
      const fresh = progressOf(body)
      if (fresh) setProgress(fresh)
      setFailed(!fresh)
      if (!ended) timer = setTimeout(() => { void read() }, PROGRESS_POLL_MS)
    }
    void read()
    return () => { stopped = true; clearTimeout(timer); ac.abort() }
  }, [url, ended])
  return { progress, failed }
}

/** The time now, every second while `running`; once stopped, the last tick stays (when the end was seen). */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    const id = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(id)
  }, [running])
  return now
}

/** The key and values of a duration: "12 s", "1 min 12 s", "1 h 3 min". */
export function elapsedParts(ms: number): { key: 'seconds' | 'minutes' | 'hours'; values: Record<string, number> } {
  const total = Math.max(0, Math.floor(ms / 1_000))
  const h = Math.floor(total / 3_600)
  const m = Math.floor((total % 3_600) / 60)
  const s = total % 60
  if (h > 0) return { key: 'hours', values: { h, m } }
  if (m > 0) return { key: 'minutes', values: { m, s } }
  return { key: 'seconds', values: { s } }
}

const parsed = (iso: string | undefined): number | null => {
  const v = iso ? Date.parse(iso) : Number.NaN
  return Number.isNaN(v) ? null : v
}

type StepState = 'done' | 'active' | 'pending' | 'failed' | 'unknown'

const STEP_ICON: Record<Exclude<StepState, 'active'>, { icon: string; color: string }> = {
  done: { icon: 'ri-checkbox-circle-fill', color: 'success.main' },
  pending: { icon: 'ri-checkbox-blank-circle-line', color: 'text.disabled' },
  failed: { icon: 'ri-close-circle-fill', color: 'error.main' },
  unknown: { icon: 'ri-question-fill', color: 'warning.main' },
}

/**
 * One step of the horizontal line: the line that leads to it (but for the
 * first), its icon and label, and its time or duration below the label.
 */
function Step({ state, label, aside, first }: { state: StepState; label: string; aside?: string | null; first?: boolean }) {
  let labelColor = 'text.primary'
  if (state === 'failed') labelColor = 'error.main'
  else if (state === 'pending') labelColor = 'text.secondary'
  const reached = state !== 'pending'
  return (
    <Box component="li" data-step={state} sx={{ display: 'flex', alignItems: 'flex-start', flex: first ? '0 0 auto' : '1 1 0', minWidth: 0 }}>
      {!first && (
        <Box aria-hidden sx={{ flex: 1, minWidth: 16, height: 2, mt: '9px', mx: 1, borderRadius: 1, bgcolor: reached ? 'success.main' : 'divider', opacity: reached ? 0.6 : 1 }} />
      )}
      <Box sx={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Box sx={{ width: 18, height: 20, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            {state === 'active'
              ? <K8sSpinner size={16} />
              : <Box component="i" className={STEP_ICON[state].icon} aria-hidden sx={{ color: STEP_ICON[state].color, fontSize: 18, lineHeight: 1 }} />}
          </Box>
          <Typography variant="body2" color={labelColor} noWrap sx={{ fontWeight: state === 'active' || state === 'failed' ? 600 : 400 }}>{label}</Typography>
        </Box>
        <Typography variant="caption" color="text.secondary" sx={{ pl: '24px', minHeight: 20, fontVariantNumeric: 'tabular-nums' }}>{aside ?? ''}</Typography>
      </Box>
    </Box>
  )
}

/** A bordered block with its title: the resources, the events. */
function Panel({ icon, title, testId, children }: { icon: string; title: string; testId: string; children: ReactNode }) {
  return (
    <Box component="section" data-testid={testId} aria-label={title} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75, borderBottom: '1px solid', borderColor: 'divider' }}>
        <i className={icon} style={{ fontSize: 16, opacity: 0.75 }} aria-hidden />
        <Typography variant="subtitle2" component="h3" sx={{ fontWeight: 600 }}>{title}</Typography>
      </Box>
      {children}
    </Box>
  )
}

const BAD_REASON = /BackOff|Err|Fail|Invalid|Unschedulable|OOM/i

/** Running and ready, or bound: green; an error: red; anything still waiting: orange. */
function podColor(p: ProgressPod): string {
  if (p.reason && BAD_REASON.test(p.reason)) return 'error.main'
  if (p.phase === 'Failed') return 'error.main'
  if (p.phase === 'Succeeded' || (p.phase === 'Running' && p.total > 0 && p.ready === p.total)) return 'success.main'
  return 'warning.main'
}

function volumeColor(v: ProgressVolume): string {
  if (v.phase === 'Bound') return 'success.main'
  if (v.phase === 'Lost') return 'error.main'
  return 'warning.main'
}

const MONO = { fontFamily: 'monospace', fontSize: '0.8rem' } as const

type Tone = 'neutral' | 'warning' | 'error'

const TONE_COLOR: Record<Tone, string> = { neutral: 'text.secondary', warning: 'warning.main', error: 'error.main' }

/** A round badge holding an icon, tinted with its tone: the column on the left of the resources and events. */
function IconBadge({ icon, tone, testId }: { icon: string; tone: Tone; testId?: string }) {
  const color = TONE_COLOR[tone]
  return (
    <Box
      data-testid={testId} data-tone={tone} data-icon={icon}
      sx={{
        width: 26, height: 26, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
        color, bgcolor: tone === 'neutral' ? 'action.hover' : theme => alpha(theme.palette[tone].main, 0.16),
      }}
    >
      <i className={icon} style={{ fontSize: 15, lineHeight: 1 }} aria-hidden />
    </Box>
  )
}

/**
 * One resource on two lines: its name (full name in its tooltip), then its
 * type and details; its state on the right, behind a dot of its color.
 */
function ResourceRow({ testId, icon, kind, name, details, state, stateColor }: {
  testId: string; icon: string; kind: string; name: string; details: string; state: string; stateColor: string
}) {
  return (
    <Box data-testid={testId} sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', columnGap: 1.25, alignItems: 'center' }}>
      <IconBadge icon={icon} tone="neutral" />
      <Box sx={{ minWidth: 0 }}>
        <Tooltip title={name} placement="top-start">
          <Typography variant="body2" noWrap sx={{ ...MONO, fontWeight: 600 }}>{name}</Typography>
        </Tooltip>
        <Typography variant="caption" color="text.secondary" noWrap component="div">
          <span>{kind}</span>
          {details && <>{' · '}<span>{details}</span></>}
        </Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, whiteSpace: 'nowrap' }}>
        <Box aria-hidden sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: stateColor }} />
        <Typography variant="body2" color={stateColor} sx={{ fontWeight: 500 }}>{state}</Typography>
      </Box>
    </Box>
  )
}

/** The pods and volumes of the release, two lines each. */
function Resources({ pods, volumes }: { pods: ProgressPod[]; volumes: ProgressVolume[] }) {
  const t = useTranslations('kubernetes.helm.deploy')
  const empty = (text: string) => <Typography variant="body2" color="text.secondary">{text}</Typography>
  return (
    <Panel icon="ri-stack-line" title={t('resources')} testId="deploy-resources">
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, px: 1.5, py: 1 }}>
        {pods.length === 0 && empty(t('noPods'))}
        {pods.slice(0, PODS_SHOWN).map(p => (
          <ResourceRow
            key={`pod-${p.name}`} testId="deploy-pod" icon="ri-hexagon-line" kind={t('kind.pod')} name={p.name}
            details={t('podReady', { count: `${p.ready}/${p.total}` })} state={p.reason ?? p.phase} stateColor={podColor(p)}
          />
        ))}
        {pods.length > PODS_SHOWN && (
          <Typography variant="caption" color="text.secondary" data-testid="deploy-more-pods" sx={{ pl: '36px' }}>
            {t('morePods', { count: pods.length - PODS_SHOWN })}
          </Typography>
        )}
        {volumes.length === 0 && empty(t('noVolumes'))}
        {volumes.map(v => (
          <ResourceRow
            key={`pvc-${v.name}`} testId="deploy-volume" icon="ri-hard-drive-3-line" kind={t('kind.volume')} name={v.name}
            details={[v.size, v.storageClass].filter(Boolean).join(' · ')} state={v.phase} stateColor={volumeColor(v)}
          />
        ))}
      </Box>
    </Panel>
  )
}

/** Newest first, an event without a time last, whatever order the server sent. */
export function newestFirst(events: ProgressEvent[]): ProgressEvent[] {
  return [...events].sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''))
}

/** The icon of an event, from its reason: the first rule that matches; a failure before anything else. */
const EVENT_ICONS: { match: RegExp; icon: string }[] = [
  { match: BAD_REASON, icon: 'ri-error-warning-line' },
  { match: /^Scheduled$/, icon: 'ri-calendar-check-line' },
  { match: /^Pull/, icon: 'ri-download-2-line' },
  { match: /^Started$/, icon: 'ri-play-circle-line' },
  { match: /^Killing$/, icon: 'ri-stop-circle-line' },
  { match: /Attach/, icon: 'ri-links-line' },
  { match: /Provision/, icon: 'ri-hard-drive-3-line' },
  { match: /^Wait/, icon: 'ri-hourglass-line' },
  { match: /^Scaling/, icon: 'ri-stack-line' },
  { match: /Create/, icon: 'ri-add-circle-line' },
]

export function eventLook(e: Pick<ProgressEvent, 'reason' | 'type'>): { icon: string; tone: Tone } {
  const reason = e.reason ?? ''
  let tone: Tone = 'neutral'
  if (BAD_REASON.test(reason)) tone = 'error'
  else if (e.type === 'Warning') tone = 'warning'
  const rule = EVENT_ICONS.find(r => r.match.test(reason))
  let icon = rule?.icon ?? 'ri-information-line'
  if (!rule && tone !== 'neutral') icon = 'ri-error-warning-line'
  return { icon, tone }
}

/**
 * The latest events of the release as a timeline, in their own scrolling
 * block: an icon badge per event linked by a line, the reason and its time
 * on the first line, the message under them.
 */
function Events({ events, clock }: { events: ProgressEvent[]; clock: (ms: number) => string }) {
  const t = useTranslations('kubernetes.helm.deploy')
  const sorted = newestFirst(events)
  return (
    <Panel icon="ri-file-list-3-line" title={t('eventsCount', { count: events.length })} testId="deploy-events">
      <Box sx={{ maxHeight: 240, overflowY: 'auto', px: 1.5, py: 1, display: 'flex', flexDirection: 'column' }}>
        {sorted.length === 0 && <Typography variant="body2" color="text.secondary">{t('noEvents')}</Typography>}
        {sorted.map((e, i) => {
          const at = parsed(e.time ?? undefined)
          const look = eventLook(e)
          const last = i === sorted.length - 1
          return (
            <Box key={`${e.time}-${i}`} data-testid="deploy-event" data-type={e.type} data-tone={look.tone} sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 1.25 }}>
              <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                <IconBadge icon={look.icon} tone={look.tone} testId="deploy-event-icon" />
                {!last && <Box aria-hidden sx={{ flex: 1, width: 2, minHeight: 8, my: 0.5, borderRadius: 1, bgcolor: 'divider' }} />}
              </Box>
              <Box sx={{ minWidth: 0, pb: last ? 0 : 1.25 }}>
                <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, minHeight: 26 }}>
                  <Typography data-testid="deploy-event-reason" variant="body2" color={look.tone === 'neutral' ? 'text.primary' : TONE_COLOR[look.tone]} sx={{ fontWeight: 600, minWidth: 0, flex: 1, wordBreak: 'break-word', lineHeight: '26px' }}>{e.reason}</Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{at === null ? '' : clock(at)}</Typography>
                </Box>
                <Typography data-testid="deploy-event-message" variant="body2" color="text.secondary" sx={{ wordBreak: 'break-word' }}>{e.message}</Typography>
              </Box>
            </Box>
          )
        })}
      </Box>
    </Panel>
  )
}

/** The three steps of the operation on one line: accepted, deploying, ready. */
function Steps({ op, acceptedAt, clock }: { op: HelmOperation; acceptedAt: number; clock: (ms: number) => string }) {
  const t = useTranslations('kubernetes.helm.deploy')
  const ended = isEnded(op.status)
  // One clock, the browser's: from the acceptance (the 202) to now, or to the moment the end was seen.
  const end = useNow(!ended)
  const elapsed = elapsedParts(end - acceptedAt)
  const duration = t(`elapsed.${elapsed.key}`, elapsed.values)

  let deploy: { state: StepState; label: string; aside: string | null }
  if (op.status === 'succeeded') deploy = { state: 'done', label: t('step.deployed'), aside: duration }
  else if (op.status === 'failed') deploy = { state: 'failed', label: t('step.deployFailed'), aside: duration }
  else if (op.status === 'lost') deploy = { state: 'unknown', label: t('step.deployUnknown'), aside: null }
  else deploy = { state: 'active', label: t('step.deploying'), aside: duration }

  const succeeded = op.status === 'succeeded'
  // The live region says the step reached, never the running clock.
  const announced = succeeded ? `${deploy.label}. ${t('step.ready')}` : deploy.label
  return (
    <>
      <Box component="ol" sx={{ m: 0, p: 0, listStyle: 'none', display: 'flex', alignItems: 'flex-start' }}>
        <Step first state="done" label={t('step.accepted')} aside={clock(acceptedAt)} />
        <Step {...deploy} />
        <Step state={succeeded ? 'done' : 'pending'} label={t('step.ready')} aside={succeeded ? clock(end) : null} />
      </Box>
      <Box role="status" aria-live="polite" sx={visuallyHidden}>{announced}</Box>
    </>
  )
}

/** Follows an install or an upgrade once it is accepted: its steps, the pods, volumes and events of the release. */
export function DeployStatus({
  clusterId, op, chart, version, publisher, verified, signed, target, isUpgrade, onClose, onOpen, onBack,
}: DeployStatusProps) {
  const t = useTranslations('kubernetes.helm')
  const tc = useTranslations('common')
  const locale = useLocale()
  const ended = isEnded(op.status)
  const { progress, failed } = useReleaseProgress(clusterId, target, ended)
  // Shown as soon as the request is accepted: its mount is the acceptance (the browser's clock).
  const [acceptedAt] = useState(() => Date.now())
  const failedInstall = op.status === 'failed' && !isUpgrade
  const uninstall = useUninstallThenBack(clusterId, target, failedInstall, onBack)
  const u = uninstall.state
  const owned = uninstall.ownership.kind
  // A failed upgrade keeps a deployed revision; a failed install whose release is not its own leaves the name taken.
  const backOffered = op.status === 'failed' && (isUpgrade || owned === 'taken' || owned === 'absent' || owned === 'unread')
  const unreadParts = progress?.unread ?? []
  const listFormat = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' })

  // The release is handed over once, however often the button is pressed.
  const opened = useRef(false)
  const open = () => {
    if (opened.current) return
    opened.current = true
    onOpen()
  }

  const clock = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' })

  return (
    <Box sx={SHEET_SX}>
      <Box sx={SHEET_BODY_SX}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <i className={HELM_ICON} style={{ fontSize: 18 }} aria-hidden />
          <Typography sx={{ fontWeight: 600 }}>{chart}</Typography>
          <Typography variant="body2">{version}</Typography>
          {publisher && <Typography variant="body2" color="text.secondary">{`· ${publisher}`}</Typography>}
          <PublisherBadges verified={verified} signed={signed} />
          <Box component="i" className="ri-arrow-right-line" aria-hidden sx={{ color: 'text.secondary', mx: 0.5 }} />
          <Typography variant="body2" sx={MONO} data-testid="deploy-target">{`${target.namespace}/${target.release}`}</Typography>
        </Box>

        <Steps op={op} acceptedAt={acceptedAt} clock={clock} />

        {op.status === 'failed' && (
          <Alert severity="error" sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            <AlertTitle>{t('chart.op.failed')}</AlertTitle>
            {op.error && <Box>{op.error}</Box>}
            {podSecurityRefusal(op.error) && <Box sx={{ mt: 1 }}>{t('chart.op.podSecurity')}</Box>}
          </Alert>
        )}
        {op.status === 'lost' && <Alert severity="warning">{t('chart.op.lost')}</Alert>}

        {progress === null && !failed
          ? <Box sx={{ display: 'flex', justifyContent: 'center', py: 1 }}><K8sSpinner size={18} /></Box>
          : (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
              {progress && (
                <>
                  <Resources pods={progress.pods} volumes={progress.volumes} />
                  <Events events={progress.events} clock={clock} />
                </>
              )}
              {failed && <Typography variant="caption" color="text.secondary">{t('deploy.readError')}</Typography>}
              {!failed && unreadParts.length > 0 && (
                <Typography variant="caption" color="text.secondary">
                  {t('deploy.partialRead', { lists: listFormat.format(unreadParts.map(p => t(`deploy.part.${p}`))) })}
                </Typography>
              )}
            </Box>
          )}
      </Box>

      <UninstallNotice u={uninstall} target={target} />

      <Box sx={SHEET_ACTIONS_SX}>
        {u.step === 'confirm' ? (
          <>
            <Button onClick={uninstall.cancel}>{tc('cancel')}</Button>
            <Button variant="contained" color="error" onClick={uninstall.confirm}>{tc('confirm')}</Button>
          </>
        ) : (
          <>
            {backOffered && (
              <Button onClick={onBack} startIcon={<i className="ri-arrow-go-back-line" />}>{t('deploy.backToSheet')}</Button>
            )}
            {failedInstall && owned === 'own' && (
              <Button onClick={uninstall.ask} disabled={uninstall.uninstalling} startIcon={<i className="ri-delete-bin-line" />}>{t('deploy.uninstallBack')}</Button>
            )}
            <Button onClick={onClose}>{t('close')}</Button>
            {op.status === 'succeeded' && (
              <Button variant="contained" onClick={open} startIcon={<i className="ri-external-link-line" />}>{t('deploy.openRelease')}</Button>
            )}
          </>
        )}
      </Box>
    </Box>
  )
}
