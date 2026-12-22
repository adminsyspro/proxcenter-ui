'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, Collapse, IconButton, InputAdornment, Stack, Table, TableBody, TableCell, TableHead,
  TablePagination, TableRow, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { Listing, RegistryPublic, RepoItem, TagItem } from '@/lib/k8s/registries/types'
import type { ClusterScan, ImageUse } from '@/lib/k8s/registries/usage'
import { displayRepository } from '@/lib/k8s/registries/imageRef'
import { formatChecked } from '../ClusterCard'
import { formatBytes } from '@/utils/format'
import { ICONS, IconLabel, WORKLOAD_ICON } from './FormRow'
import { clusterCount, errorKey, filterRepos, usesOf } from './registryUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'

const PAGE_SIZES = [25, 50, 100]
/** Tags live inside an opened repository: a short page. */
const TAG_PAGE_SIZES = [10, 25, 50]

type Usage = { uses: Record<string, ImageUse[]>; clusters: ClusterScan[]; readAt: string }

async function getJson<T>(url: string): Promise<{ ok: true; body: T; error?: undefined } | { ok: false; error: string; body?: undefined }> {
  const res = await fetch(url, { cache: 'no-store' }).catch(() => null)
  const body = await res?.json().catch(() => null)
  if (res?.ok && body) return { ok: true, body: body as T }
  return { ok: false, error: errorKey(body?.error) }
}

/** The tags workloads run first, then the registry's order. */
export function orderTags(items: TagItem[], useCount: Map<string, number>): TagItem[] {
  return [...items.filter(t => useCount.has(t.name)), ...items.filter(t => !useCount.has(t.name))]
}

/** How many workloads run each tag (no tag in a reference means latest). */
export function tagUseCount(uses: ImageUse[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const u of uses) {
    const tag = u.tag ?? (u.digest ? '' : 'latest')
    if (tag) out.set(tag, (out.get(tag) ?? 0) + 1)
  }
  return out
}

/** sha256:0123456789ab, enough to tell two digests apart. */
export function shortDigest(digest?: string): string {
  if (!digest) return ''
  const [algo, hex] = digest.includes(':') ? digest.split(':') : ['', digest]
  return algo ? `${algo}:${hex.slice(0, 12)}` : hex.slice(0, 12)
}

function Tags({ registry, repo, useCount }: { registry: RegistryPublic; repo: RepoItem; useCount: Map<string, number> }) {
  const t = useTranslations('kubernetes.registries')
  const [tags, setTags] = useState<Listing<TagItem> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(TAG_PAGE_SIZES[0])
  useEffect(() => {
    let live = true
    void getJson<Listing<TagItem>>(`/api/v1/k8s/registries/${registry.id}/tags?ref=${encodeURIComponent(repo.ref)}`).then(r => {
      if (!live) return
      if (r.ok) setTags(r.body)
      else setError(r.error)
    })
    return () => { live = false }
  }, [registry.id, repo.ref])
  const ordered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const items = orderTags(tags?.items ?? [], useCount)
    return needle ? items.filter(tag => tag.name.toLowerCase().includes(needle)) : items
  }, [tags, useCount, q])
  if (error) return <Alert severity='error' sx={{ py: 0 }}>{t(`errors.${error}`)}</Alert>
  if (!tags) return <K8sLoading minHeight={60} size={20} />
  if (!tags.items.length) return <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('repos.noTags')}</Typography>
  const hasDigest = tags.items.some(tag => !!tag.digest)
  const hasSize = tags.items.some(tag => tag.size !== undefined)
  const hasUpdated = tags.items.some(tag => !!tag.updatedAt)
  const shown = ordered.slice(page * pageSize, (page + 1) * pageSize)
  return (
    <Box>
      {tags.items.length > TAG_PAGE_SIZES[0] && (
        <TextField
          size='small' value={q} onChange={e => { setQ(e.target.value); setPage(0) }} placeholder={t('repos.searchTags')}
          sx={{ width: 240, mb: 0.5 }}
          slotProps={{
            htmlInput: { 'aria-label': t('repos.searchTags') },
            input: { startAdornment: <InputAdornment position='start'><i className='ri-search-line' style={{ fontSize: 16 }} /></InputAdornment> },
          }}
        />
      )}
      <Table size='small' sx={{ '& td, & th': { py: 0.5 } }}>
        <TableHead>
          <TableRow>
            <TableCell>{t('repos.tag')}</TableCell>
            {hasDigest && <TableCell>{t('repos.digest')}</TableCell>}
            {hasSize && <TableCell align='right'>{t('repos.size')}</TableCell>}
            {hasUpdated && <TableCell>{t('repos.updated')}</TableCell>}
            <TableCell>{t('repos.usedBy')}</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {shown.map(tag => {
            const count = useCount.get(tag.name) ?? 0
            return (
              <TableRow key={`${tag.name}-${tag.digest ?? ''}`}>
                <TableCell><IconLabel icon={ICONS.tag} label={tag.name} /></TableCell>
                {hasDigest && <TableCell sx={{ color: 'text.secondary' }} title={tag.digest}>{shortDigest(tag.digest)}</TableCell>}
                {hasSize && <TableCell align='right'>{tag.size === undefined ? '' : formatBytes(tag.size, 1)}</TableCell>}
                {hasUpdated && <TableCell>{tag.updatedAt ? new Date(tag.updatedAt).toLocaleDateString() : ''}</TableCell>}
                <TableCell>
                  {count > 0 && <Chip size='small' color='primary' variant='outlined' label={t('repos.tagUses', { count })} />}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
      {ordered.length > TAG_PAGE_SIZES[0] && (
        <TablePagination
          component='div' count={ordered.length} page={page} onPageChange={(_e, p) => setPage(p)}
          rowsPerPage={pageSize} rowsPerPageOptions={TAG_PAGE_SIZES}
          onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
        />
      )}
      {tags.truncated && <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('repos.tagsTruncated', { count: tags.items.length })}</Typography>}
    </Box>
  )
}

function Uses({ uses }: { uses: ImageUse[] }) {
  const t = useTranslations('kubernetes.registries')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  if (!uses.length) return <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('repos.unused')}</Typography>
  const shown = uses.slice(page * pageSize, (page + 1) * pageSize)
  return (
    <>
    <Table size='small' sx={{ '& td, & th': { py: 0.5 } }}>
      <TableHead>
        <TableRow>
          <TableCell>{t('uses.cluster')}</TableCell>
          <TableCell>{t('uses.namespace')}</TableCell>
          <TableCell>{t('uses.workload')}</TableCell>
          <TableCell>{t('uses.container')}</TableCell>
          <TableCell>{t('uses.image')}</TableCell>
        </TableRow>
      </TableHead>
      <TableBody>
        {shown.map(u => (
          <TableRow key={`${u.clusterId}/${u.namespace}/${u.kind}/${u.name}/${u.container}`}>
            <TableCell><IconLabel icon={ICONS.cluster} label={u.clusterName} /></TableCell>
            <TableCell><IconLabel icon={ICONS.k8sNamespace} label={u.namespace} /></TableCell>
            <TableCell><IconLabel icon={WORKLOAD_ICON[u.kind] ?? ICONS.repository} label={[t(`uses.kinds.${u.kind}`), u.name].join(' ')} /></TableCell>
            <TableCell>{u.container}</TableCell>
            <TableCell><IconLabel icon={ICONS.tag} label={u.tag ?? (shortDigest(u.digest) || 'latest')} /></TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    {uses.length > PAGE_SIZES[0] && (
      <TablePagination
        component='div' count={uses.length} page={page} onPageChange={(_e, p) => setPage(p)}
        rowsPerPage={pageSize} rowsPerPageOptions={PAGE_SIZES}
        onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
      />
    )}
    </>
  )
}

/** The repositories of one registry, with the workloads running each of them. */
export default function RegistryRepositories({ registry }: { registry: RegistryPublic }) {
  const t = useTranslations('kubernetes.registries')
  const [repos, setRepos] = useState<Listing<RepoItem> | null>(null)
  const [reposError, setReposError] = useState<string | null>(null)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [q, setQ] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  const [open, setOpen] = useState<Set<string>>(new Set())

  const usageUrl = `/api/v1/k8s/registries/${registry.id}/usage`
  const refreshUsage = async () => {
    setUsageLoading(true)
    const r = await getJson<Usage>(`${usageUrl}?refresh=1`)
    setUsageLoading(false)
    if (r.ok) setUsage(r.body)
  }

  useEffect(() => {
    let live = true
    void getJson<Listing<RepoItem>>(`/api/v1/k8s/registries/${registry.id}/repositories`).then(r => {
      if (!live) return
      if (r.ok) setRepos(r.body)
      else setReposError(r.error)
    })
    void getJson<Usage>(usageUrl).then(r => { if (live && r.ok) setUsage(r.body) })
    return () => { live = false }
  }, [registry.id, usageUrl])

  const filtered = useMemo(() => filterRepos(repos?.items ?? [], q), [repos, q])
  // A plain OCI registry gives names only: its count and date columns would stay empty.
  const hasTagCount = repos?.items.some(r => r.tagCount !== undefined) ?? false
  const hasUpdated = repos?.items.some(r => !!r.updatedAt) ?? false
  const columns = 2 + (hasTagCount ? 1 : 0) + (hasUpdated ? 1 : 0)
  const shown = filtered.slice(page * pageSize, (page + 1) * pageSize)
  const failed = usage?.clusters.filter(c => !c.ok) ?? []
  const partial = usage?.clusters.some(c => c.truncated) ?? false
  const toggle = (name: string) => setOpen(s => {
    const n = new Set(s)
    if (n.has(name)) n.delete(name)
    else n.add(name)
    return n
  })

  if (reposError) return <Alert severity='error'>{t(`errors.${reposError}`)}</Alert>
  if (!repos) return <K8sLoading minHeight={100} />

  return (
    <Stack spacing={1}>
      <Stack direction='row' spacing={1.5} sx={{ alignItems: 'center' }}>
        <TextField
          size='small' value={q} onChange={e => { setQ(e.target.value); setPage(0) }} placeholder={t('repos.search')}
          sx={{ width: 260 }}
          slotProps={{
            htmlInput: { 'aria-label': t('repos.search') },
            input: { startAdornment: <InputAdornment position='start'><i className='ri-search-line' style={{ fontSize: 16 }} /></InputAdornment> },
          }}
        />
        <Typography variant='body2' sx={{ color: 'text.secondary', flex: 1 }}>
          {t('repos.count', { count: repos.items.length })}
          {repos.truncated ? ` ${t('repos.truncated')}` : ''}
        </Typography>
        {usage && (
          <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('repos.usageRead', { ago: formatChecked(usage.readAt) || '0s' })}</Typography>
        )}
        <IconButton size='small' onClick={() => { void refreshUsage() }} disabled={usageLoading} title={t('repos.refreshUsage')} aria-label={t('repos.refreshUsage')}>
          {usageLoading ? <K8sSpinner size={14} /> : <i className='ri-refresh-line' style={{ fontSize: 16 }} />}
        </IconButton>
      </Stack>
      {failed.length > 0 && (
        <Alert severity='warning' sx={{ py: 0 }}>
          {t('repos.clustersFailed', { clusters: failed.map(c => c.clusterName).join(', ') })}
        </Alert>
      )}
      {partial && <Alert severity='info' sx={{ py: 0 }}>{t('repos.clustersPartial')}</Alert>}
      {filtered.length === 0 ? (
        <Typography variant='body2' sx={{ color: 'text.secondary', py: 1 }}>{t(repos.items.length ? 'repos.noMatch' : 'repos.empty')}</Typography>
      ) : (
        <Table size='small'>
          <TableHead>
            <TableRow>
              <TableCell>{t('repos.repository')}</TableCell>
              {hasTagCount && <TableCell align='right'>{t('repos.tags')}</TableCell>}
              {hasUpdated && <TableCell>{t('repos.updated')}</TableCell>}
              <TableCell>{t('repos.usedBy')}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {shown.map(repo => {
              const uses = usesOf(usage?.uses ?? null, repo)
              const expanded = open.has(repo.name)
              return (
                <Fragment key={repo.ref}>
                  <TableRow hover onClick={() => toggle(repo.name)} sx={{ cursor: 'pointer', '& > td': { borderBottom: expanded ? 'none' : undefined } }}>
                    <TableCell>
                      <Stack direction='row' spacing={1} sx={{ alignItems: 'center' }}>
                        <i className={expanded ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} style={{ fontSize: 16, opacity: 0.6 }} />
                        <i className='ri-box-3-line' style={{ fontSize: 16, opacity: 0.75 }} />
                        <Typography variant='body2' noWrap>{displayRepository(registry.registryHost, repo.name)}</Typography>
                      </Stack>
                    </TableCell>
                    {hasTagCount && <TableCell align='right'>{repo.tagCount ?? ''}</TableCell>}
                    {hasUpdated && <TableCell>{repo.updatedAt ? new Date(repo.updatedAt).toLocaleDateString() : ''}</TableCell>}
                    <TableCell>
                      {uses.length > 0 && (
                        <Chip
                          size='small' color='primary' variant='outlined'
                          label={t('repos.usedByCount', { workloads: uses.length, clusters: clusterCount(uses) })}
                        />
                      )}
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell colSpan={columns} sx={{ py: 0, borderBottom: expanded ? undefined : 'none' }}>
                      <Collapse in={expanded} unmountOnExit>
                        <Stack spacing={1.5} sx={{ py: 1.5, pl: 4 }}>
                          <Box>
                            <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('repos.tags')}</Typography>
                            <Tags registry={registry} repo={repo} useCount={tagUseCount(uses)} />
                          </Box>
                          <Box>
                            <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('repos.usedBy')}</Typography>
                            <Uses uses={uses} />
                          </Box>
                        </Stack>
                      </Collapse>
                    </TableCell>
                  </TableRow>
                </Fragment>
              )
            })}
          </TableBody>
        </Table>
      )}
      {filtered.length > PAGE_SIZES[0] && (
        <TablePagination
          component='div' count={filtered.length} page={page} onPageChange={(_e, p) => setPage(p)}
          rowsPerPage={pageSize} rowsPerPageOptions={PAGE_SIZES}
          onRowsPerPageChange={e => { setPageSize(Number(e.target.value)); setPage(0) }}
        />
      )}
    </Stack>
  )
}
