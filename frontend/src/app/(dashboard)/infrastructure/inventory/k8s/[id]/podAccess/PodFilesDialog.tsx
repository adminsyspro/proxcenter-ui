'use client'
import { useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Breadcrumbs, Button, Dialog, DialogContent, DialogTitle, IconButton, Link, MenuItem, Select,
  Table, TableBody, TableCell, TableHead, TablePagination, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { usePaginationLabels } from '../usePaginationLabels'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { formatBytes } from '@/utils/format'
import type { FileEntry } from '@/lib/k8s/podAccess/files'
import type { ResourceListItem } from '@/lib/k8s/types'
import { ENTRY_ICON, FILE_PAGE_SIZES, breadcrumbs, opensAsDirectory, containerCanOpen, containersOf, filesQuery, firstOpenable, joinPath, parentPath, podErrorKey, shellOf, type PodShells } from './podAccessUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'

type Listing = { state: 'loading' } | { state: 'error'; code: string } | { state: 'ready'; entries: FileEntry[]; truncated: boolean }

/** The files of one of the pod's containers, read only: browse the directories, download a file. */
export function PodFilesDialog({ clusterId, pod, shells, onClose }: { clusterId: string; pod: ResourceListItem; shells?: PodShells; onClose: () => void }) {
  const t = useTranslations('kubernetes.podAccess')
  const pager = usePaginationLabels()
  const containers = containersOf(pod)
  const [container, setContainer] = useState(() => firstOpenable('files', pod, shells))
  const [path, setPath] = useState('/')
  const [listing, setListing] = useState<Listing>({ state: 'loading' })
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(FILE_PAGE_SIZES[0])
  const target = useMemo(() => ({ namespace: pod.namespace ?? '', pod: pod.name, container }), [pod.namespace, pod.name, container])
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/files`

  useEffect(() => {
    if (!container) return
    const ac = new AbortController()
    fetch(`${base}?${filesQuery(target, path)}`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        setListing(res.ok ? { state: 'ready', entries: body?.entries ?? [], truncated: !!body?.truncated } : { state: 'error', code: podErrorKey(body?.error) })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setListing({ state: 'error', code: 'unreachable' }) })
    return () => ac.abort()
  }, [base, target, path, container])

  const go = (next: string) => { setListing({ state: 'loading' }); setPath(next); setSearch(''); setPage(0) }
  const entries = listing.state === 'ready' ? listing.entries.filter(e => !search || e.name.toLowerCase().includes(search.toLowerCase())) : []
  const visible = entries.slice(page * pageSize, (page + 1) * pageSize)

  return (
    <Dialog open onClose={onClose} maxWidth="lg" fullWidth slotProps={{ paper: { sx: { height: '80vh' } } }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className="ri-folder-open-line" />
        {t('files.title', { name: pod.name })}
        <Tooltip title={t('files.readOnly')}>
          <i className="ri-lock-line" aria-label={t('files.readOnly')} style={{ fontSize: 16, opacity: 0.6 }} />
        </Tooltip>
        <Box sx={{ flex: 1 }} />
        <IconButton size="small" onClick={onClose} aria-label={t('close')}><i className="ri-close-line" /></IconButton>
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <i className="ri-box-3-line" style={{ fontSize: 16, opacity: 0.75 }} />
          <Select
            size="small" value={container} sx={{ ...SMALL_SELECT_SX, minWidth: 220 }} inputProps={{ 'aria-label': t('container') }}
            onChange={e => { setContainer(String(e.target.value)); go('/') }}
          >
            {containers.map(c => {
              const usable = containerCanOpen('files', shellOf(shells, pod, c))
              return <MenuItem key={c} value={c} disabled={!usable}>{usable ? c : t('noShellOption', { name: c })}</MenuItem>
            })}
          </Select>
          <IconButton size="small" disabled={path === '/'} onClick={() => go(parentPath(path))} aria-label={t('files.up')}>
            <i className="ri-arrow-up-line" />
          </IconButton>
          <Breadcrumbs maxItems={8} sx={{ flex: 1, minWidth: 0 }}>
            {breadcrumbs(path).map((b, i, all) => {
              const label = b.path === '/' ? <i className="ri-hard-drive-2-line" aria-label={t('files.root')} style={{ fontSize: 15, verticalAlign: 'middle' }} /> : b.name
              return i === all.length - 1
                ? <Typography key={b.path} variant="body2" sx={{ fontWeight: 600 }}>{label}</Typography>
                : <Link key={b.path} component="button" variant="body2" underline="hover" onClick={() => go(b.path)}>{label}</Link>
            })}
          </Breadcrumbs>
          <TextField
            size="small" value={search} placeholder={t('files.search')} sx={{ width: 220 }}
            onChange={e => { setSearch(e.target.value); setPage(0) }}
            slotProps={{ htmlInput: { 'aria-label': t('files.search') } }}
          />
        </Box>

        {listing.state === 'loading' && <K8sLoading />}
        {listing.state === 'error' && <Alert severity="error">{t(`error.${listing.code}`)}</Alert>}
        {listing.state === 'ready' && listing.truncated && <Alert severity="warning">{t('files.truncated')}</Alert>}
        {listing.state === 'ready' && entries.length === 0 && <Typography sx={{ color: 'text.secondary' }}>{t('files.empty')}</Typography>}

        {visible.length > 0 && (
          <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            <Table size="small" stickyHeader>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ width: 32 }} />
                  <TableCell>{t('files.name')}</TableCell>
                  <TableCell align="right">{t('files.size')}</TableCell>
                  <TableCell>{t('files.modified')}</TableCell>
                  <TableCell>{t('files.mode')}</TableCell>
                  <TableCell sx={{ width: 48 }} />
                </TableRow>
              </TableHead>
              <TableBody>
                {visible.map(e => (
                  <TableRow
                    key={e.name} hover
                    sx={{ cursor: opensAsDirectory(e.type) ? 'pointer' : 'default' }}
                    onClick={() => { if (opensAsDirectory(e.type)) go(joinPath(path, e.name)) }}
                  >
                    <TableCell><i className={ENTRY_ICON[e.type]} style={{ fontSize: 16, opacity: 0.8 }} /></TableCell>
                    <TableCell sx={{ fontWeight: opensAsDirectory(e.type) ? 600 : 400, wordBreak: 'break-all' }}>{e.name}</TableCell>
                    <TableCell align="right">{e.type === 'file' ? formatBytes(e.size) : ''}</TableCell>
                    <TableCell>{e.modifiedAt ? new Date(e.modifiedAt).toLocaleString() : ''}</TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{e.mode}</TableCell>
                    <TableCell>
                      {e.type === 'file' && (
                        <Tooltip title={t('files.download')}>
                          <IconButton
                            size="small" component="a" aria-label={t('files.download')}
                            href={`${base}/download?${filesQuery(target, joinPath(path, e.name))}`}
                            onClick={ev => ev.stopPropagation()}
                          >
                            <i className="ri-download-2-line" />
                          </IconButton>
                        </Tooltip>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
        {entries.length > FILE_PAGE_SIZES[0] && (
          <TablePagination
            {...pager}
            component="div" count={entries.length} page={page} rowsPerPage={pageSize} rowsPerPageOptions={FILE_PAGE_SIZES}
            onPageChange={(_, p) => setPage(p)} onRowsPerPageChange={ev => { setPageSize(Number(ev.target.value)); setPage(0) }}
          />
        )}
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button onClick={onClose}>{t('close')}</Button>
        </Box>
      </DialogContent>
    </Dialog>
  )
}
