'use client'
import { useEffect, useState, type ReactNode } from 'react'
import {
  Alert, Box, Checkbox, Chip, Dialog, DialogContent, DialogTitle, FormControlLabel, IconButton, InputAdornment,
  List, ListItemButton, TablePagination, TextField, Typography,
} from '@mui/material'
import { useLocale, useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import type { CatalogPackage } from '@/lib/k8s/helm/catalog'
import { HELM_ICON } from './helmUi'
import { PublisherBadges } from './PublisherBadges'
import { ABOVE_TASKBAR_DIALOG, SHEET_HOST_SX } from '../sidePanel'
import {
  CATALOG_PAGE, MIN_SEARCH_LENGTH, SEARCH_DEBOUNCE_MS, TOOL_NAMES, catalogErrorKey, catalogSearchPath, gitopsTools,
} from './catalogUi'

export interface CatalogDialogProps {
  clusterId: string
  open: boolean
  canManage: boolean
  onClose: () => void
  /** A chart was installed: the release to show. */
  onInstalled: (target: { namespace: string; release: string }) => void
  /**
   * The sheet of a clicked package; `back` returns to the list with its search
   * and page; `ctx` carries what the sheet needs from the dialog.
   */
  renderSheet?: (pkg: CatalogPackage, back: () => void, ctx: SheetContext) => ReactNode
}

/** What the dialog hands its sheet: the GitOps tools of the cluster, the right, the end of an install. */
export interface SheetContext {
  gitops: ('argocd' | 'flux')[]
  canManage: boolean
  done: (target: { namespace: string; release: string }) => void
  /** Closes the dialog from the deployment status: the install goes on, the list is read again. */
  close: () => void
  /** The title of the deployment status while it shows (the dialog narrows), null otherwise. */
  deploying: (title: string | null) => void
}

function PackageLogo({ pkg }: { pkg: CatalogPackage }) {
  const [failed, setFailed] = useState(false)
  if (!pkg.logoImageId || failed) return <i className={HELM_ICON} style={{ fontSize: 24 }} />
  return (
    <img
      src={`https://artifacthub.io/image/${encodeURIComponent(pkg.logoImageId)}`}
      referrerPolicy="no-referrer"
      loading="lazy"
      alt=""
      width={24}
      height={24}
      style={{ objectFit: 'contain' }}
      onError={() => setFailed(true)}
    />
  )
}

function PackageRow({ pkg, onSelect }: { pkg: CatalogPackage; onSelect: (pkg: CatalogPackage) => void }) {
  const t = useTranslations('kubernetes.helm')
  const publisher = pkg.repo?.displayName || pkg.repo?.organization || pkg.repo?.name
  return (
    <ListItemButton onClick={() => onSelect(pkg)} sx={{ gap: 1.5, alignItems: 'flex-start', borderRadius: 1 }}>
      <Box sx={{ width: 28, pt: 0.5, display: 'flex', justifyContent: 'center' }}><PackageLogo pkg={pkg} /></Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
          <Typography sx={{ fontWeight: 600 }}>{pkg.name}</Typography>
          {publisher && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{publisher}</Typography>}
          {pkg.official && <Chip size="small" variant="outlined" label={t('catalog.official')} />}
          <PublisherBadges verified={pkg.repo?.verifiedPublisher} signed={pkg.signed} />
          {pkg.deprecated && <Chip size="small" variant="outlined" color="warning" label={t('catalog.deprecated')} />}
        </Box>
        {pkg.description && (
          <Typography variant="body2" sx={{ color: 'text.secondary' }} noWrap>{pkg.description}</Typography>
        )}
      </Box>
      <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0 }}>
        <Typography variant="body2">{pkg.version}</Typography>
        {pkg.appVersion && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('appVersion', { version: pkg.appVersion })}</Typography>}
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 56, justifyContent: 'flex-end' }} title={t('catalog.stars')}>
        <i className="ri-star-line" style={{ fontSize: 14 }} />
        <Typography variant="body2">{pkg.stars}</Typography>
      </Box>
    </ListItemButton>
  )
}

/** Searches Artifact Hub and opens the sheet of a chart. */
export function CatalogDialog({ clusterId, open, canManage, onClose, onInstalled, renderSheet }: CatalogDialogProps) {
  const t = useTranslations('kubernetes.helm')
  const locale = useLocale()
  const pager = usePaginationLabels()
  const [input, setInput] = useState('')
  const [text, setText] = useState('')
  const [official, setOfficial] = useState(false)
  const [verified, setVerified] = useState(false)
  const [page, setPage] = useState(0)
  const [result, setResult] = useState<{ packages: CatalogPackage[]; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<CatalogPackage | null>(null)
  const [tools, setTools] = useState<('argocd' | 'flux')[]>([])
  const [deployTitle, setDeployTitle] = useState<string | null>(null)

  useEffect(() => {
    const id = setTimeout(() => { setText(input); setPage(0) }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [input])

  useEffect(() => {
    if (!open) return
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/gitops`, { signal: ac.signal })
      .then(async res => (res.ok ? res.json().catch(() => null) : null))
      .then(body => {
        if (ac.signal.aborted) return
        setTools(gitopsTools(body && Array.isArray(body.rows) ? body : null))
      })
      .catch(() => { if (!ac.signal.aborted) setTools([]) })
    return () => ac.abort()
  }, [clusterId, open])

  const searchable = text.trim().length >= MIN_SEARCH_LENGTH
  useEffect(() => {
    if (!open) return
    if (!searchable) { setResult(null); setError(null); setLoading(false); return }
    const ac = new AbortController()
    setLoading(true)
    fetch(catalogSearchPath(clusterId, text, page, official, verified), { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (ac.signal.aborted) return
        if (!res.ok) { setError(catalogErrorKey(String(body?.error ?? ''))); setResult(null); return }
        setError(null)
        setResult({ packages: Array.isArray(body?.packages) ? body.packages : [], total: Number(body?.total) || 0 })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') { setError('generic'); setResult(null) } })
      .finally(() => { if (!ac.signal.aborted) setLoading(false) })
    return () => ac.abort()
  }, [clusterId, open, searchable, text, page, official, verified])

  const toolList = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(tools.map(k => TOOL_NAMES[k]))

  // Closed from the deployment status: the next opening starts from the list.
  const close = () => {
    if (deployTitle) setSelected(null)
    onClose()
  }
  const deploying = deployTitle !== null && !!selected

  let sheet: ReactNode = null
  if (selected && renderSheet) {
    sheet = renderSheet(selected, () => setSelected(null), {
      gitops: tools,
      canManage,
      done: target => { setSelected(null); onInstalled(target) },
      close: () => { setSelected(null); onClose() },
      deploying: setDeployTitle,
    })
  } else if (selected) {
    sheet = (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <IconButton size="small" onClick={() => setSelected(null)} aria-label={t('catalog.back')}><i className="ri-arrow-left-line" /></IconButton>
        <Typography>{t('catalog.selected', { name: selected.name })}</Typography>
      </Box>
    )
  }

  return (
    <Dialog open={open} onClose={close} fullWidth maxWidth={deploying ? 'sm' : 'md'} sx={ABOVE_TASKBAR_DIALOG}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={HELM_ICON} style={{ fontSize: 20 }} />
        <Box sx={{ flex: 1 }}>{deploying ? deployTitle : t(canManage ? 'catalog.title' : 'catalog.browse')}</Box>
        <IconButton size="small" onClick={close} aria-label={t('close')}><i className="ri-close-line" /></IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ minHeight: deploying ? 0 : 360, ...(selected ? SHEET_HOST_SX : {}) }}>
        {selected ? sheet : (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            {tools.length > 0 && <Alert severity="warning">{t('catalog.gitops', { tools: toolList })}</Alert>}
            <TextField
              size="small"
              autoFocus
              value={input}
              onChange={e => setInput(e.target.value)}
              placeholder={t('catalog.search')}
              slotProps={{
                input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> },
                htmlInput: { 'aria-label': t('catalog.search') },
              }}
            />
            <Box sx={{ display: 'flex', gap: 2 }}>
              <FormControlLabel
                control={<Checkbox size="small" checked={official} onChange={e => { setOfficial(e.target.checked); setPage(0) }} />}
                label={t('catalog.filterOfficial')}
              />
              <FormControlLabel
                control={<Checkbox size="small" checked={verified} onChange={e => { setVerified(e.target.checked); setPage(0) }} />}
                label={t('catalog.filterVerified')}
              />
            </Box>

            {!searchable && <Typography sx={{ color: 'text.secondary' }}>{t('catalog.hint')}</Typography>}
            {error && <Alert severity="error">{t(`catalog.error.${error}`)}</Alert>}
            {loading && <K8sLoading />}
            {searchable && !loading && !error && result?.packages.length === 0 && (
              <Typography sx={{ color: 'text.secondary' }}>{t('catalog.empty')}</Typography>
            )}

            {!!result?.packages.length && (
              <>
                <List dense disablePadding sx={{ opacity: loading ? 0.5 : 1 }}>
                  {result.packages.map(p => (
                    <PackageRow key={p.id} pkg={p} onSelect={setSelected} />
                  ))}
                </List>
                <TablePagination
                  {...pager}
                  component="div"
                  count={result.total}
                  page={page}
                  onPageChange={(_, p) => setPage(p)}
                  rowsPerPage={CATALOG_PAGE}
                  rowsPerPageOptions={[]}
                />
              </>
            )}
          </Box>
        )}
      </DialogContent>
    </Dialog>
  )
}
