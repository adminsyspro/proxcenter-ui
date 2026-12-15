'use client'
import { useEffect, useMemo, useState } from 'react'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Tab, Tabs } from '@mui/material'
import { useTranslations } from 'next-intl'
import { parse, stringify } from 'yaml'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import {
  applyToDeployment, DEFAULT_REQUESTS, emptyForm, firstErrorTab, fromDeployment, quotaAsk, quotaCountsRequests, quotaRoom, quotaShortfall,
  tabOf, TABS, toObjects, validateForm, type DeployForm, type EditLocks, type FormTab, type ManagedBy,
} from '@/lib/k8s/forms/deployment'
import { ApplyReview, type ApplyResult } from '../yaml/ApplyReview'
import { applyErrorKey } from '../yaml/applyErrors'
import { actionsOf, buildDiagram, refAction } from '@/lib/k8s/forms/diagram'
import { useDeployOptions } from './useDeployOptions'
import { DeployDiagram } from './DeployDiagram'
import { GeneralTab } from './GeneralTab'
import { NetworkTab } from './NetworkTab'
import { EnvironmentTab } from './EnvironmentTab'
import { StorageTab } from './StorageTab'
import { ResourcesTab } from './ResourcesTab'
import { HealthTab } from './HealthTab'
import type { TabProps } from './types'

type Step = 'loading' | 'form' | 'review' | 'done'

/** Errors said only once the form was sent: an empty field is not wrong while it is being filled. */
const LATE = new Set(['required', 'requestsRequired', 'serviceNeedsPort', 'ingressNeedsService'])

const TAB_ICONS: Record<FormTab, string> = {
  general: 'ri-apps-2-line', network: 'ri-share-forward-line', environment: 'ri-braces-line', storage: 'ri-hard-drive-2-line', resources: 'ri-cpu-line', health: 'ri-heart-pulse-line',
}

// The dialog is as tall as the tab shown, no taller: no empty band above its buttons. A centred
// dialog would then move its tabs under the pointer at each change of tab, so it hangs from a
// fixed top instead and only its bottom edge moves.
const TOP_OFFSET = '10vh'
const TOP_ANCHORED = {
  '& .MuiDialog-container': { alignItems: 'flex-start' },
  '& .MuiDialog-paper': { mt: TOP_OFFSET, maxHeight: `calc(100% - ${TOP_OFFSET} - 32px - var(--taskbar-height, 0px))` },
} as const
/** While the lists load: about the height of the first tab, so the dialog does not jump when it shows. */
const LOADING_HEIGHT = 300

/** The Deployment edited, as it was read. */
interface Read { object: Record<string, unknown>; yaml: string; form: DeployForm; locks: EditLocks; managedBy: ManagedBy | null; claim: string | null }

const yamlOf = (o: unknown) => stringify(o, { lineWidth: 0 })

export interface DeployTarget { namespace: string; name: string }

/** The namespace a new application is proposed in: the one the explorer shows, else "default", else the first the caller may deploy in. */
function proposedNamespace(shown: string | undefined, namespaces: string[]): string {
  if (shown && namespaces.includes(shown)) return shown
  if (namespaces.includes('default')) return 'default'
  return namespaces[0] ?? ''
}

/**
 * Deploys an application without writing YAML, or changes an existing
 * Deployment (`edit`): tabs of settings, then the same review and apply as a
 * YAML import. The form only writes YAML: "Check" runs the dry run and shows
 * what would change, "Apply" writes it, "View the YAML" hands it to the YAML
 * dialog. k8s.manage on the cluster, or in a project of it.
 */
export function DeployAppDialog({ clusterId, namespaces, namespace, edit, memberLimited = false, onClose, onApplied, onOpenYaml }: {
  clusterId: string
  /** The namespaces the caller may deploy in. */
  namespaces: string[]
  /** The namespace proposed for a new application. */
  namespace?: string
  /** The Deployment to change; absent to deploy a new application. */
  edit?: DeployTarget
  /** The caller is a project member: the Service types are the ones its cluster lets members have. */
  memberLimited?: boolean
  onClose: () => void
  onApplied: () => void
  /** Hands the YAML over to the YAML dialog: `loaded` is the Deployment as read, for an edit. */
  onOpenYaml: (yaml: string, loaded?: string) => void
}) {
  const t = useTranslations('kubernetes.deployForm')
  const tYaml = useTranslations('kubernetes.yaml')
  const editing = !!edit
  const [step, setStep] = useState<Step>(editing ? 'loading' : 'form')
  const [raw, setRaw] = useState<DeployForm>(() => emptyForm(edit?.namespace ?? ''))
  const [read, setRead] = useState<Read | null>(null)
  const [tab, setTab] = useState<FormTab>('general')
  const [attempted, setAttempted] = useState(false)
  // The requests proposed in a namespace with a quota stand until the user sets its own.
  const [resourcesTouched, setResourcesTouched] = useState(false)
  const [results, setResults] = useState<ApplyResult[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const editNamespace = edit?.namespace
  const editName = edit?.name
  useEffect(() => {
    if (!editNamespace || !editName) return
    let live = true
    const q = new URLSearchParams({ kind: 'deployment', namespace: editNamespace, name: editName })
    fetch(`/api/v1/k8s/clusters/${clusterId}/manifest?${q}`, { cache: 'no-store' })
      .then(async res => ({ ok: res.ok, body: await res.json().catch(() => null) }))
      .then(({ ok, body }) => {
        if (!live) return
        const object = ok && typeof body?.yaml === 'string' ? (parse(body.yaml) as Record<string, unknown> | null) : null
        if (!object || typeof object !== 'object') { setError(tYaml(`error.${applyErrorKey(body?.error)}`)); setStep('form'); return }
        const r = fromDeployment(object)
        setRead({ object, yaml: body.yaml, ...r })
        setRaw(r.form)
        setStep('form')
      })
      .catch(() => { if (live) { setError(tYaml('error.unreachable')); setStep('form') } })
    return () => { live = false }
  }, [clusterId, editNamespace, editName, tYaml])

  // The list may come after the dialog opened: proposed until one is picked.
  const chosenNamespace = raw.namespace || proposedNamespace(namespace, namespaces)
  const { options, loading: optionsLoading, error: optionsError } = useDeployOptions(clusterId, chosenNamespace)
  const quotas = useMemo(() => options?.namespace?.quotas ?? [], [options])
  const requestsRequired = quotaCountsRequests(quotas)
  // A quota on requests refuses a container that sets none: the form proposes ProxCenter's defaults there.
  const form = useMemo<DeployForm>(() => {
    const untouched = !editing && !resourcesTouched && requestsRequired && !raw.resources.cpuRequest && !raw.resources.memoryRequest
    const resources = untouched ? { ...raw.resources, cpuRequest: DEFAULT_REQUESTS.cpu, memoryRequest: DEFAULT_REQUESTS.memory } : raw.resources
    return { ...raw, namespace: chosenNamespace, resources }
  }, [raw, chosenNamespace, editing, resourcesTouched, requestsRequired])
  const set = (patch: Partial<DeployForm>) => {
    if (patch.resources) setResourcesTouched(true)
    setRaw({ ...form, ...patch })
  }

  const errors = useMemo(() => validateForm(form, { requestsRequired, serviceTypes: options?.serviceTypes, edit: editing }), [form, requestsRequired, options, editing])
  const shortfall = useMemo(() => quotaShortfall(form, quotaRoom(quotas), read ? quotaAsk(read.form) : undefined), [form, quotas, read])
  const err = (path: string): string | null => {
    const code = errors[path]
    if (!code || (LATE.has(code) && !attempted)) return null
    return t(`error.${code}`)
  }
  const shownErrors = Object.entries(errors).filter(([, code]) => attempted || !LATE.has(code)).map(([path]) => path)
  const tabsWithError = new Set(shownErrors.map(tabOf))
  if (shortfall.length) tabsWithError.add('resources')
  // A few objects read from the form: cheaper to draw again than to keep.
  const diagram = buildDiagram({ form, options, errorPaths: shownErrors, edit: editing, claim: read?.claim ?? null, shortfall: shortfall.length > 0 })

  /** The YAML the form stands for, or null (and the first tab to fix shown) while something in it is wrong. */
  const written = (): string | null => {
    setAttempted(true)
    const wrong = firstErrorTab(errors) ?? (shortfall.length ? 'resources' : null)
    if (wrong) { setTab(wrong); return null }
    if (read) return yamlOf(applyToDeployment(read.object, form, read.locks))
    // Where the caller may not ask for a NodePort, its LoadBalancer opens no port on the nodes either.
    return toObjects(form, { noNodePorts: !!options && !options.serviceTypes.includes('NodePort') }).map(yamlOf).join('---\n')
  }
  const unchanged = !!read && yamlOf(applyToDeployment(read.object, form, read.locks)) === yamlOf(read.object)

  const run = async (dryRun: boolean) => {
    const yaml = written()
    if (yaml === null) return
    setBusy(true)
    setError(null)
    const body = edit
      ? { yaml, mode: 'edit', dryRun, source: 'form', expect: { kind: 'Deployment', namespace: edit.namespace, name: edit.name } }
      : { yaml, mode: 'import', dryRun, source: 'form', namespace: form.namespace }
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/manifest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
    const answer = await res?.json().catch(() => null)
    setBusy(false)
    if (!res?.ok || !Array.isArray(answer?.results)) {
      const code = applyErrorKey(answer?.error)
      setError(answer?.message ? `${tYaml(`error.${code}`)} ${answer.message}` : tYaml(`error.${code}`))
      return
    }
    setResults(answer.results)
    setStep(dryRun ? 'review' : 'done')
    if (!dryRun && answer.results.some((r: ApplyResult) => r.action !== 'failed')) onApplied()
  }

  const openYaml = () => {
    const yaml = written()
    if (yaml !== null) onOpenYaml(yaml, read?.yaml)
  }
  // What the form leaves to the YAML is edited there, from the Deployment as read.
  const editYaml = read ? () => onOpenYaml(read.yaml, read.yaml) : undefined

  const failed = results?.some(r => r.action === 'failed') ?? false
  const nothing = results?.every(r => r.action === 'unchanged') ?? false
  const unreadable = editing && !read
  const tabProps: TabProps = { form, set, err, options, edit: editing, locks: read?.locks ?? null, onEditYaml: editYaml }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth='md' fullWidth sx={TOP_ANCHORED}>
      <DialogTitle>{edit ? t('editTitle', { name: edit.name }) : t('title')}</DialogTitle>
      <DialogContent>
        {(step === 'loading' || (step === 'form' && !unreadable && optionsLoading)) && <K8sLoading minHeight={LOADING_HEIGHT} />}
        {step === 'form' && !unreadable && !optionsLoading && (
          <Box data-testid='deploy-form'>
            {read?.managedBy && <Alert severity='warning' sx={{ mb: 1.5 }} data-testid='deploy-managed'>{t(`managed.${read.managedBy}`)}</Alert>}
            {optionsError && <Alert severity='warning' sx={{ mb: 1.5 }}>{t(optionsError === 'out_of_project' ? 'optionsOutOfProject' : 'optionsError')}</Alert>}
            <DeployDiagram diagram={diagram} edit={editing} currentTab={tab} onOpen={setTab} />
            <Tabs value={tab} onChange={(_e, v: FormTab) => setTab(v)} variant='scrollable' scrollButtons='auto' sx={{ borderBottom: 1, borderColor: 'divider', minHeight: 40 }}>
              {TABS.map(x => (
                <Tab
                  key={x} value={x} sx={{ minHeight: 40, textTransform: 'none' }} data-error={tabsWithError.has(x) || undefined}
                  icon={<i className={tabsWithError.has(x) ? 'ri-error-warning-line' : TAB_ICONS[x]} style={{ fontSize: 16 }} />} iconPosition='start'
                  label={<Box component='span' sx={{ color: tabsWithError.has(x) ? 'error.main' : undefined }}>{t(`tab.${x}`)}</Box>}
                />
              ))}
            </Tabs>
            {tab === 'general' && <GeneralTab {...tabProps} namespaces={namespaces} />}
            {tab === 'network' && <NetworkTab {...tabProps} memberLimited={memberLimited} />}
            {tab === 'environment' && <EnvironmentTab {...tabProps} />}
            {tab === 'storage' && <StorageTab {...tabProps} claim={read?.claim ?? null} />}
            {tab === 'resources' && <ResourcesTab {...tabProps} shortfall={shortfall} />}
            {tab === 'health' && <HealthTab {...tabProps} />}
          </Box>
        )}
        {(step === 'review' || step === 'done') && results && (
          <Box>
            <DeployDiagram
              diagram={diagram} edit={editing} done={step === 'done'}
              actions={actionsOf(diagram, results)} refActions={diagram.refs.map(r => refAction(r, results))}
            />
            <Box sx={{ pt: 1 }}><ApplyReview results={results} done={step === 'done'} /></Box>
          </Box>
        )}
        {error && <Alert severity='error' sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      {/* The actions at the bottom right; the way to the YAML, or back to the form, alone on the left. */}
      <DialogActions sx={{ justifyContent: 'flex-end' }}>
        {step === 'form' && !unreadable && (
          <Button onClick={openYaml} disabled={busy || optionsLoading} sx={{ mr: 'auto' }} startIcon={<i className='ri-code-s-slash-line' />}>{t('viewYaml')}</Button>
        )}
        {step === 'review' && <Button onClick={() => setStep('form')} disabled={busy} sx={{ mr: 'auto' }} startIcon={<i className='ri-arrow-left-line' />}>{t('back')}</Button>}
        <Button onClick={onClose} disabled={busy}>{step === 'done' ? tYaml('close') : tYaml('cancel')}</Button>
        {step === 'form' && !unreadable && (
          <Button variant='contained' onClick={() => { void run(true) }} disabled={busy || optionsLoading || unchanged} startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-eye-line' />}>
            {t('check')}
          </Button>
        )}
        {step === 'review' && (
          <Button variant='contained' onClick={() => { void run(false) }} disabled={busy || failed || nothing} startIcon={busy ? <K8sSpinner size={14} /> : <i className='ri-check-line' />}>
            {tYaml('apply')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
