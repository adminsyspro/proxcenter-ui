'use client'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert, AlertTitle, Autocomplete, Box, Button, Checkbox, Chip, Collapse, Dialog, DialogActions, DialogContent,
  DialogTitle, FormControlLabel, IconButton, Link, MenuItem, Select, Tab, Tabs, TextField, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { CatalogDetail, ChartInfo } from '@/lib/k8s/helm/catalog'
import type { ChartSource } from '@/lib/k8s/helm/sourceRepo'
import { diffLines } from '@/lib/k8s/yamlDiff'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { DiffGrid } from '../DiffGrid'
import { HELM_ICON, releasePath } from './helmUi'
import { TOOL_NAMES } from './catalogUi'
import {
  addressLine, helmBase, isNamespaceName, isReleaseNameInput, podSecurityRefusal, startingValues, storageLine, writeErrorKey, writeErrorMessageKey, yamlProblem,
  type InfraFacts, type ProxmoxLine,
} from './chartUi'
import { PublisherBadges } from './PublisherBadges'
import { ValuesEditor } from './ValuesEditor'
import { useHelmOperation } from './useHelmOperation'

type GitopsTool = 'argocd' | 'flux'
type Loaded<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'error'; code: string }

export interface ChartSheetProps {
  clusterId: string
  source: ChartSource
  canManage: boolean
  /** Present for an upgrade: the release aimed at and its (masked) user values. */
  upgrade?: { namespace: string; release: string; currentVersion: string; overridesYaml: string }
  gitops: GitopsTool[]
  /** Name of the Flux HelmRelease that carries the release. */
  fluxOwner?: string
  /** Opens the infrastructure bricks card, when the host can. */
  onOpenInfra?: () => void
  onBack: () => void
  onDone: (target: { namespace: string; release: string }) => void
}

const LABEL_WIDTH = 160
const TABS = ['readme', 'values', 'images'] as const
type TabName = (typeof TABS)[number]

async function call(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: any }> {
  const res = await fetch(url, init)
  const body = await res.json().catch(() => null)
  return { ok: res.ok, status: res.status, body }
}

const isAbort = (e: unknown) => (e as Error)?.name === 'AbortError'

function inspectInit(source: ChartSource, version: string, signal: AbortSignal): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, version }),
    signal,
  }
}

/** An absolute https URL: the only images a README may load (never an address of the user's network, never a path of ProxCenter). */
export function isHttpsUrl(src: unknown): src is string {
  if (typeof src !== 'string') return false
  try {
    return new URL(src).protocol === 'https:'
  } catch {
    return false
  }
}

/** README links leave the application in a new tab; raw HTML is dropped (skipHtml, no rehype-raw); an image not served over https shows its text. */
const README_COMPONENTS: Components = {
  a: ({ href, children }) => <Link href={href} target="_blank" rel="noopener noreferrer" underline="hover">{children}</Link>,
  img: ({ src, alt }) => {
    if (isHttpsUrl(src)) return <img src={src} alt={alt ?? ''} referrerPolicy="no-referrer" loading="lazy" style={{ maxWidth: '100%' }} />
    return alt ? <span>{alt}</span> : null
  },
}

/**
 * The sheet fills its dialog: the chart scrolls, Cancel and Install stay in
 * view below it, a long README or values table never pushes them out of
 * reach. The host's DialogContent lays out with SHEET_HOST_SX (../sidePanel).
 */
const SHEET_SX = { display: 'flex', flexDirection: 'column', gap: 1.5, flex: 1, minHeight: 0 } as const
const SHEET_BODY_SX = { display: 'flex', flexDirection: 'column', gap: 1.5, flex: '1 1 auto', minHeight: 0, overflowY: 'auto', '& > *': { flexShrink: 0 } } as const
const SHEET_ACTIONS_SX = { display: 'flex', justifyContent: 'flex-end', gap: 1, flexShrink: 0 } as const

const README_SX = {
  maxHeight: '50vh', overflow: 'auto', px: 1, fontSize: '0.875rem',
  '& h1': { fontSize: '1.25rem', mt: 1, mb: 1 }, '& h2': { fontSize: '1.1rem', mt: 2, mb: 1 }, '& h3, & h4, & h5, & h6': { fontSize: '1rem', mt: 1.5, mb: 0.75 },
  '& pre': { fontFamily: 'monospace', fontSize: '0.8rem', p: 1.5, borderRadius: 1, border: '1px solid', borderColor: 'divider', overflow: 'auto' },
  '& code': { fontFamily: 'monospace', fontSize: '0.8rem' },
  '& table': { borderCollapse: 'collapse', display: 'block', overflow: 'auto' },
  '& th, & td': { border: '1px solid', borderColor: 'divider', px: 1, py: 0.5 },
} as const

function Line({ icon, label, children }: { icon: string; label: string; children: ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minHeight: 40 }}>
      <i className={icon} style={{ fontSize: 16, opacity: 0.75, width: 18 }} aria-hidden />
      <Typography variant="body2" color="text.secondary" sx={{ width: LABEL_WIDTH, flexShrink: 0 }}>{label}</Typography>
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>{children}</Box>
    </Box>
  )
}

type SendError = { key: string; path?: string; message?: string }

/** POSTs an install or an upgrade: the operation id, or what to tell the user. */
async function submitRelease(url: string, payload: Record<string, unknown>): Promise<{ id: string } | SendError> {
  const r = await call(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => null)
  if (r?.ok && typeof r.body?.id === 'string') return { id: r.body.id }
  return {
    key: writeErrorKey(r?.body?.error),
    ...(typeof r?.body?.path === 'string' ? { path: r.body.path } : {}),
    ...(typeof r?.body?.message === 'string' && r.body.message ? { message: r.body.message } : {}),
  }
}

/** What the cluster gives the chart: its default StorageClass (Proxmox CSI or not) and who hands out LoadBalancer addresses. */
function ProxmoxLines({ detection, onOpenInfra }: { detection: InfraFacts; onOpenInfra?: () => void }) {
  const t = useTranslations('kubernetes.helm.chart')
  const link = onOpenInfra && (
    <Button size="small" variant="text" onClick={onOpenInfra}>{t('openInfra')}</Button>
  )
  const state = (line: ProxmoxLine) => (
    <>
      <i className={line.ok ? 'ri-checkbox-circle-line' : 'ri-error-warning-line'} style={{ fontSize: 16 }} aria-hidden />
      <Typography variant="body2" color={line.ok ? 'text.primary' : 'warning.main'}>{t(line.key, line.values ?? {})}</Typography>
      {!line.ok && link}
    </>
  )
  return (
    <>
      <Line icon="ri-hard-drive-3-line" label={t('proxmoxStorage')}>{state(storageLine(detection))}</Line>
      <Line icon="ri-share-circle-line" label={t('proxmoxAddresses')}>{state(addressLine(detection))}</Line>
    </>
  )
}

/** On an upgrade, the defaults of the chosen version against those of the running one. */
function ChangesBody({ previous, next, diff, from, to }: {
  previous: Loaded<string>
  next: string | null
  diff: ReturnType<typeof diffLines> | null
  from: string
  to: string
}) {
  const t = useTranslations('kubernetes.helm')
  if (previous.state === 'loading' || next === null) {
    return <Box sx={{ display: 'flex', justifyContent: 'center', py: 1 }}><K8sSpinner size={18} /></Box>
  }
  if (previous.state === 'error') {
    return <Typography variant="body2" color="text.secondary">{t('chart.changes.unavailable')}</Typography>
  }
  if (!diff) return null
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Typography variant="caption" color="text.secondary">
        {diff.changes === 0 ? t('compare.identical') : t('compare.changes', { count: diff.changes })}
        {diff.truncated ? ` ${t('compare.truncated')}` : ''}
      </Typography>
      <DiffGrid rows={diff.rows} leftLabel={from} rightLabel={to} maxHeight={320} />
    </Box>
  )
}

function VersionChanges({ from, to, previous, next }: { from: string; to: string; previous: Loaded<string>; next: string | null }) {
  const t = useTranslations('kubernetes.helm')
  const [open, setOpen] = useState(false)
  const diff = useMemo(() => (open && previous.state === 'ready' && next !== null ? diffLines(previous.value, next) : null), [open, previous, next])
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Box>
        <Button
          size="small"
          aria-expanded={open}
          startIcon={<i className={open ? 'ri-arrow-up-s-line' : 'ri-arrow-down-s-line'} />}
          onClick={() => setOpen(o => !o)}
        >
          {t('chart.changes.title')}
        </Button>
      </Box>
      <Collapse in={open} unmountOnExit>
        <ChangesBody previous={previous} next={next} diff={diff} from={from} to={to} />
      </Collapse>
    </Box>
  )
}

function SheetHeader({ chart, detail, upgrade, busy, onBack }: {
  chart: string
  detail: Loaded<CatalogDetail>
  upgrade?: ChartSheetProps['upgrade']
  busy: boolean
  onBack: () => void
}) {
  const t = useTranslations('kubernetes.helm')
  const repo = detail.state === 'ready' ? detail.value.repo : undefined
  const publisher = repo?.displayName || repo?.organization || repo?.name
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
      <IconButton size="small" onClick={onBack} disabled={busy} aria-label={t('catalog.back')}><i className="ri-arrow-left-line" /></IconButton>
      <i className={HELM_ICON} style={{ fontSize: 18 }} aria-hidden />
      <Typography sx={{ fontWeight: 600 }}>{chart}</Typography>
      {detail.state === 'ready' && (
        <>
          {publisher && <Typography variant="body2" color="text.secondary">{publisher}</Typography>}
          {detail.value.official && <Chip size="small" variant="outlined" label={t('catalog.official')} />}
          <PublisherBadges verified={repo?.verifiedPublisher} signed={detail.value.signed} />
          {detail.value.deprecated && <Chip size="small" variant="outlined" color="warning" label={t('catalog.deprecated')} />}
        </>
      )}
      {upgrade && <Chip size="small" variant="outlined" label={t('chart.upgradeOf', { release: upgrade.release })} />}
    </Box>
  )
}

/** What Proxmox gives the cluster, and (for an install) its namespaces. */
function useClusterFacts(clusterId: string, isUpgrade: boolean, canManage: boolean) {
  const [detection, setDetection] = useState<InfraFacts | null>(null)
  const [namespaces, setNamespaces] = useState<string[]>([])
  useEffect(() => {
    const ac = new AbortController()
    const root = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}`
    call(`${root}/infra`, { signal: ac.signal, cache: 'no-store' })
      .then(r => { if (!ac.signal.aborted) setDetection(r.ok && r.body?.detection ? r.body.detection : null) })
      .catch(() => { /* the Proxmox lines stay hidden */ })
    if (!isUpgrade && canManage) {
      call(`${root}/resources?kind=namespace`, { signal: ac.signal, cache: 'no-store' })
        .then(r => {
          if (ac.signal.aborted || !Array.isArray(r.body?.items)) return
          setNamespaces((r.body.items as { name?: string }[]).map(i => i.name ?? '').filter(Boolean).sort((a, b) => a.localeCompare(b)))
        })
        .catch(() => { /* free typing only */ })
    }
    return () => ac.abort()
  }, [clusterId, isUpgrade, canManage])
  return { detection, namespaces }
}

interface ReleaseFieldsProps {
  release: string
  namespace: string
  namespaces: string[]
  /** An upgrade, or an operation under way: the target cannot change. */
  fixed: boolean
  isUpgrade: boolean
  onRelease: (v: string) => void
  onNamespace: (v: string) => void
}

/** The name of the release and its namespace, checked as the user types. */
function ReleaseFields({ release, namespace, namespaces, fixed, isUpgrade, onRelease, onNamespace }: ReleaseFieldsProps) {
  const t = useTranslations('kubernetes.helm')
  const nameOk = isReleaseNameInput(release)
  const namespaceOk = isNamespaceName(namespace)
  let namespaceHelp: string | null = null
  if (!namespaceOk) namespaceHelp = t('chart.namespaceInvalid')
  else if (!isUpgrade) namespaceHelp = t('chart.namespaceHint')
  return (
    <>
      <Line icon={HELM_ICON} label={t('chart.release')}>
        <TextField
          size="small"
          value={release}
          disabled={fixed}
          onChange={e => onRelease(e.target.value)}
          error={!nameOk}
          helperText={nameOk ? null : t('chart.releaseInvalid')}
          sx={{ width: 320 }}
          slotProps={{ htmlInput: { 'aria-label': t('chart.release'), spellCheck: false } }}
        />
      </Line>
      <Line icon="ri-stack-line" label={t('col.namespace')}>
        <Autocomplete
          freeSolo
          size="small"
          options={namespaces}
          inputValue={namespace}
          onInputChange={(_, v) => onNamespace(v)}
          disabled={fixed}
          sx={{ width: 320 }}
          renderInput={({ inputProps, ...params }) => (
            <TextField
              {...params}
              error={!namespaceOk}
              helperText={namespaceHelp}
              slotProps={{ htmlInput: { ...inputProps, 'aria-label': t('col.namespace'), spellCheck: false } }}
            />
          )}
        />
      </Line>
    </>
  )
}

interface ChartTabsProps {
  tab: TabName
  d: CatalogDetail
  upgrade?: ChartSheetProps['upgrade']
  version: string | null
  previous: Loaded<string>
  chart: ChartInfo | null
  chartLoading: boolean
  chartError: string | null
  editor: { value: string; defaults: string; problem: ReturnType<typeof yamlProblem>; onChange: (v: string) => void; disabled: boolean; readOnly: boolean }
}

/** The README, the values editor (with the comparison on an upgrade) or the images of the chosen version. */
function ChartTabs({ tab, d, upgrade, version, previous, chart, chartLoading, chartError, editor }: ChartTabsProps) {
  const t = useTranslations('kubernetes.helm')
  return (
    <>
      {tab === 'readme' && (
        d.readme?.trim()
          ? <Box sx={README_SX}><Markdown remarkPlugins={[remarkGfm]} components={README_COMPONENTS} skipHtml>{d.readme}</Markdown></Box>
          : <Typography color="text.secondary">{t('chart.readmeEmpty')}</Typography>
      )}

      {tab === 'images' && (
        d.images?.length
          ? (
            <Box component="ul" sx={{ m: 0, pl: 2.5, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
              {d.images.map(img => <Typography key={img} component="li" variant="body2" sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>{img}</Typography>)}
            </Box>
          )
          : <Typography color="text.secondary">{t('chart.imagesEmpty')}</Typography>
      )}

      {tab === 'values' && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {upgrade && version && (
            <VersionChanges from={upgrade.currentVersion} to={version} previous={previous} next={chart ? chart.values ?? '' : null} />
          )}
          {chartLoading && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <K8sSpinner size={16} />
              <Typography variant="body2" color="text.secondary">{t('chart.reading')}</Typography>
            </Box>
          )}
          {!chartError && (
            <ValuesEditor base={upgrade ? 'release' : 'chart'} {...editor} />
          )}
        </Box>
      )}
    </>
  )
}

interface OperationStatusProps {
  sendError: SendError | null
  opLabel: string | null
  succeeded: boolean
  op: ReturnType<typeof useHelmOperation>
}

/** What the request and the operation say: the refusal, the progress, the outcome. */
function OperationStatus({ sendError, opLabel, succeeded, op }: OperationStatusProps) {
  const t = useTranslations('kubernetes.helm')
  return (
    <>
      {sendError && (
        <Alert severity="error" sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {t(writeErrorMessageKey(sendError.key), { path: sendError.path ?? '' })}
          {sendError.key === 'generic' && sendError.message ? ` ${sendError.message}` : ''}
        </Alert>
      )}
      {opLabel && (
        <Box role="status" sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <K8sSpinner size={18} />
          <Typography variant="body2">{opLabel}</Typography>
        </Box>
      )}
      {succeeded && <Alert severity="success">{t('chart.op.succeeded')}</Alert>}
      {op.status === 'failed' && (
        <Alert severity="error" sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          <AlertTitle>{t('chart.op.failed')}</AlertTitle>
          {op.error && <Box>{op.error}</Box>}
          {podSecurityRefusal(op.error) && <Box sx={{ mt: 1 }}>{t('chart.op.podSecurity')}</Box>}
        </Alert>
      )}
      {op.status === 'lost' && <Alert severity="warning">{t('chart.op.lost')}</Alert>}
    </>
  )
}

/** The package: first its latest version, then the chosen one (README and images follow the version). */
function useCatalogDetail(base: string, src: ChartSource) {
  const [detail, setDetail] = useState<Loaded<CatalogDetail>>({ state: 'loading' })
  const [version, setVersion] = useState<string | null>(null)
  const detailVersion = useRef<string | null>(null)
  useEffect(() => {
    if (version !== null && detailVersion.current === version) return
    const ac = new AbortController()
    const q = new URLSearchParams({ repo: src.repo, chart: src.chart })
    if (version) q.set('version', version)
    call(`${base}/catalog/package?${q.toString()}`, { signal: ac.signal })
      .then(r => {
        if (ac.signal.aborted) return
        if (!r.ok || !r.body) {
          // A later version's failure keeps the sheet of the first one.
          if (detailVersion.current === null) setDetail({ state: 'error', code: String(r.body?.error ?? '') })
          return
        }
        const d = r.body as CatalogDetail
        detailVersion.current = d.version
        setDetail({ state: 'ready', value: d })
        if (version === null) setVersion(d.version)
      })
      .catch(e => { if (!isAbort(e) && detailVersion.current === null) setDetail({ state: 'error', code: '' }) })
    return () => ac.abort()
  }, [base, src, version])
  return { detail, version, setVersion }
}

/** The chart of the chosen version: digest and values.yaml; the editor starts over on it. */
function useChartInfo(base: string, src: ChartSource, version: string | null, overridesYaml: string | undefined) {
  const [info, setInfo] = useState<{ version: string; loaded: Loaded<ChartInfo> } | null>(null)
  const [values, setValues] = useState('')
  const [start, setStart] = useState('')
  useEffect(() => {
    if (!version) return
    const ac = new AbortController()
    setInfo({ version, loaded: { state: 'loading' } })
    call(`${base}/chart/inspect`, inspectInit(src, version, ac.signal))
      .then(r => {
        if (ac.signal.aborted) return
        if (!r.ok || !r.body) { setInfo({ version, loaded: { state: 'error', code: String(r.body?.error ?? '') } }); return }
        const chart = r.body as ChartInfo
        const first = startingValues(chart.values ?? '', overridesYaml)
        setInfo({ version, loaded: { state: 'ready', value: chart } })
        setStart(first)
        setValues(first)
      })
      .catch(e => { if (!isAbort(e)) setInfo({ version, loaded: { state: 'error', code: '' } }) })
    return () => ac.abort()
  }, [base, src, version, overridesYaml])
  return { info, start, values, setValues }
}

/** On an upgrade, the running version's defaults, for the comparison. */
function usePreviousDefaults(base: string, src: ChartSource, currentVersion: string | undefined) {
  const [previous, setPrevious] = useState<Loaded<string>>({ state: 'loading' })
  useEffect(() => {
    if (!currentVersion) return
    const ac = new AbortController()
    call(`${base}/chart/inspect`, inspectInit(src, currentVersion, ac.signal))
      .then(r => {
        if (ac.signal.aborted) return
        setPrevious(r.ok && r.body ? { state: 'ready', value: String(r.body.values ?? '') } : { state: 'error', code: String(r.body?.error ?? '') })
      })
      .catch(e => { if (!isAbort(e)) setPrevious({ state: 'error', code: '' }) })
    return () => ac.abort()
  }, [base, src, currentVersion])
  return previous
}

type ChartInfoState = { version: string; loaded: Loaded<ChartInfo> } | null

/** The chart read for the chosen version, whether it is loading, or why it failed. */
function chartOfVersion(info: ChartInfoState, version: string | null): { chart: ChartInfo | null; loading: boolean; error: string | null } {
  const current = info?.version === version ? info : null
  return {
    chart: current?.loaded.state === 'ready' ? current.loaded.value : null,
    loading: !!version && (!current || current.loaded.state === 'loading'),
    error: current?.loaded.state === 'error' ? current.loaded.code : null,
  }
}

/** The versions to offer, and the app and Kubernetes versions shown for the chosen one. */
function versionFacts(d: CatalogDetail, version: string | null, chart: ChartInfo | null) {
  const versions = d.versions?.length ? d.versions : [{ version: d.version, appVersion: d.appVersion, ts: 0, prerelease: false }]
  const shown = versions.find(v => v.version === version)
  return {
    versions,
    appVersion: chart?.appVersion || shown?.appVersion || '',
    kubeVersion: chart?.kubeVersion || d.kubeVersion || '',
  }
}

/** How long the sheet shows a succeeded operation before it hands the release over. */
export const DONE_DELAY_MS = 1_500

/**
 * Tells the host once, DONE_DELAY_MS after the operation of `opId` has
 * succeeded (the success stays in sight meanwhile), which release it put in
 * place. Unmounting the sheet or another operation cancels the wait.
 */
function useDoneOnSuccess(status: string, opId: string | null, target: { current: { namespace: string; release: string } | null }, onDone: ChartSheetProps['onDone']) {
  const doneFor = useRef<string | null>(null)
  // The latest callback, so that a host re-render does not restart the wait.
  const onDoneRef = useRef(onDone)
  useEffect(() => { onDoneRef.current = onDone }, [onDone])
  useEffect(() => {
    if (status !== 'succeeded' || !opId || doneFor.current === opId || !target.current) return
    const placed = target.current
    const timer = setTimeout(() => {
      doneFor.current = opId
      onDoneRef.current(placed)
    }, DONE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [status, opId, target])
}

/** The send button is live when the form is valid and nothing is under way. */
function canSendRelease(f: { canManage: boolean; chart: ChartInfo | null; checked: boolean; problem: unknown; nameOk: boolean; namespaceOk: boolean; fluxBlocked: boolean; locked: boolean }): boolean {
  const valid = !!f.chart && f.checked && !f.problem && f.nameOk && f.namespaceOk
  return f.canManage && valid && !f.fluxBlocked && !f.locked
}

/** A catalog chart: its versions, README, values and images, and its install or upgrade. */
export function ChartSheet({
  clusterId, source, canManage, upgrade, gitops, fluxOwner, onOpenInfra, onBack, onDone,
}: ChartSheetProps) {
  const t = useTranslations('kubernetes.helm')
  const tc = useTranslations('common')
  const locale = useLocale()
  const base = helmBase(clusterId)
  // The host may pass a new source object on every render: the reads follow its fields only.
  const { repo: sourceRepo, chart: sourceChart } = source
  const src = useMemo<ChartSource>(() => ({ type: 'artifacthub', repo: sourceRepo, chart: sourceChart }), [sourceRepo, sourceChart])
  const isUpgrade = !!upgrade

  const [tab, setTab] = useState<TabName>(upgrade ? 'values' : 'readme')
  const [release, setRelease] = useState(upgrade?.release ?? source.chart)
  const [namespace, setNamespace] = useState(upgrade?.namespace ?? 'default')
  const [pendingVersion, setPendingVersion] = useState<string | null>(null)
  const [fluxAck, setFluxAck] = useState(false)
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<SendError | null>(null)
  const [opId, setOpId] = useState<string | null>(null)
  const op = useHelmOperation(clusterId, opId)
  const target = useRef<{ namespace: string; release: string } | null>(null)
  const overridesYaml = upgrade?.overridesYaml

  const { detail, version, setVersion } = useCatalogDetail(base, src)
  const { info, start, values, setValues } = useChartInfo(base, src, version, overridesYaml)
  const previous = usePreviousDefaults(base, src, upgrade?.currentVersion)
  const { detection, namespaces } = useClusterFacts(clusterId, isUpgrade, canManage)

  useDoneOnSuccess(op.status, opId, target, onDone)

  const { chart, loading: chartLoading, error: chartError } = chartOfVersion(info, version)
  const dirty = values !== start

  const chooseVersion = useCallback((v: string) => {
    if (v === version) return
    if (dirty) setPendingVersion(v)
    else setVersion(v)
  }, [version, dirty, setVersion])

  // Parsed once, behind the typing: a large values.yaml must not slow each keystroke.
  const checkedValues = useDeferredValue(values)
  const problem = useMemo(() => yamlProblem(checkedValues), [checkedValues])
  const checked = checkedValues === values
  const nameOk = isReleaseNameInput(release)
  const namespaceOk = isNamespaceName(namespace)
  const busy = sending || op.status === 'queued' || op.status === 'running'
  const succeeded = op.status === 'succeeded'
  const locked = busy || succeeded
  const canSend = canSendRelease({ canManage, chart, checked, problem, nameOk, namespaceOk, fluxBlocked: !!fluxOwner && !fluxAck, locked })

  const send = async () => {
    if (!chart || !version) return
    const to = { namespace, release }
    target.current = to
    setSendError(null)
    setOpId(null)
    setSending(true)
    const url = upgrade ? `${releasePath(clusterId, { namespace: to.namespace, name: to.release })}/upgrade` : `${base}/releases`
    const sent = await submitRelease(url, { source: src, version, digest: chart.digest, namespace: to.namespace, release: to.release, values })
    setSending(false)
    if ('id' in sent) setOpId(sent.id)
    else setSendError(sent)
  }

  const header = <SheetHeader chart={source.chart} detail={detail} upgrade={upgrade} busy={busy} onBack={onBack} />

  if (detail.state !== 'ready') {
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        {header}
        {detail.state === 'loading'
          ? <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><K8sSpinner size={24} /></Box>
          : <Alert severity="error">{t(writeErrorMessageKey(writeErrorKey(detail.code)), { path: '' })}</Alert>}
      </Box>
    )
  }

  const d = detail.value
  const { versions, appVersion, kubeVersion } = versionFacts(d, version, chart)
  const toolList = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(gitops.map(k => TOOL_NAMES[k]))
  const opLabel = op.status === 'queued' || op.status === 'running' ? t(`chart.op.${op.status}`) : null

  return (
    <Box sx={SHEET_SX}>
      <Box sx={SHEET_BODY_SX}>
        {header}
        {gitops.length > 0 && <Alert severity="warning">{t('catalog.gitops', { tools: toolList })}</Alert>}

        <Box sx={{ display: 'flex', flexDirection: 'column' }}>
          <Line icon="ri-price-tag-3-line" label={t('chart.version')}>
            <Select
              size="small"
              value={version ?? ''}
              disabled={locked}
              onChange={e => chooseVersion(String(e.target.value))}
              inputProps={{ 'aria-label': t('chart.version') }}
              MenuProps={{ slotProps: { paper: { sx: { maxHeight: 360 } } } }}
              sx={{ minWidth: 200 }}
            >
              {versions.map(v => (
                <MenuItem key={v.version} value={v.version}>
                  {v.prerelease ? t('chart.prerelease', { version: v.version }) : v.version}
                </MenuItem>
              ))}
            </Select>
          </Line>
          {appVersion && (
            <Line icon="ri-apps-line" label={t('col.appVersion')}><Typography variant="body2">{appVersion}</Typography></Line>
          )}
          {kubeVersion && (
            <Line icon="ri-ship-line" label={t('chart.kubeVersion')}><Typography variant="body2">{kubeVersion}</Typography></Line>
          )}
          {/* A reader (k8s.view) sees the chart, not an install form. */}
          {canManage && (
            <ReleaseFields
              release={release}
              namespace={namespace}
              namespaces={namespaces}
              fixed={!!upgrade || locked}
              isUpgrade={isUpgrade}
              onRelease={setRelease}
              onNamespace={setNamespace}
            />
          )}
          {detection && <ProxmoxLines detection={detection} onOpenInfra={onOpenInfra} />}
        </Box>

        <Tabs value={tab} onChange={(_, v: TabName) => setTab(v)} sx={{ minHeight: 36, borderBottom: 1, borderColor: 'divider' }}>
          {TABS.map(name => <Tab key={name} value={name} label={t(`chart.tab.${name}`)} />)}
        </Tabs>

        <ChartTabs
          tab={tab}
          d={d}
          upgrade={upgrade}
          version={version}
          previous={previous}
          chart={chart}
          chartLoading={chartLoading}
          chartError={chartError}
          editor={{ value: values, defaults: start, problem, onChange: setValues, disabled: !chart || locked, readOnly: !canManage }}
        />

        {chartError !== null && <Alert severity="error">{t(writeErrorMessageKey(writeErrorKey(chartError)), { path: '' })}</Alert>}

        {fluxOwner && canManage && (
          <FormControlLabel
            control={<Checkbox size="small" checked={fluxAck} disabled={locked} onChange={e => setFluxAck(e.target.checked)} />}
            label={t('chart.flux', { owner: fluxOwner })}
          />
        )}

        <OperationStatus sendError={sendError} opLabel={opLabel} succeeded={succeeded} op={op} />
      </Box>

      <Box sx={SHEET_ACTIONS_SX}>
        <Button onClick={onBack} disabled={busy}>{tc('cancel')}</Button>
        {canManage && (
          <Button
            variant="contained"
            disabled={!canSend}
            onClick={() => { void send() }}
            startIcon={busy ? <K8sSpinner size={14} /> : <i className={upgrade ? 'ri-arrow-up-circle-line' : 'ri-download-2-line'} />}
          >
            {upgrade ? t('chart.upgrade') : t('chart.install')}
          </Button>
        )}
      </Box>

      <Dialog open={pendingVersion !== null} onClose={() => setPendingVersion(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('chart.resetConfirm.title')}</DialogTitle>
        <DialogContent>
          <Typography variant="body2">{t(upgrade ? 'chart.resetConfirm.bodyUpgrade' : 'chart.resetConfirm.body', { version: pendingVersion ?? '' })}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPendingVersion(null)}>{tc('cancel')}</Button>
          <Button variant="contained" onClick={() => { setVersion(pendingVersion); setPendingVersion(null) }}>{t('chart.resetConfirm.confirm')}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
