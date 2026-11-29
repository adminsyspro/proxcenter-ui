'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  Alert, Box, Chip, CircularProgress, Collapse, IconButton, InputAdornment, Stack, Table, TableBody, TableCell, TableHead,
  TablePagination, TableRow, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { Listing, RegistryPublic, RepoItem, TagItem } from '@/lib/k8s/registries/types'
import type { ClusterScan, ImageUse } from '@/lib/k8s/registries/usage'
import { displayRepository } from '@/lib/k8s/registries/imageRef'
import { formatChecked } from '../ClusterCard'
import { clusterCount, errorKey, filterRepos, usesOf } from './registryUi'

const PAGE_SIZES = [25, 50, 100]

type Usage = { uses: Record<string, ImageUse[]>; clusters: ClusterScan[]; readAt: string }

async function getJson<T>(url: string): Promise<{ ok: true; body: T } | { ok: false; error: string }> {
  const res = await fetch(url, { cache: 'no-store' }).catch(() => null)
  const body = await res?.json().catch(() => null)
  if (res?.ok && body) return { ok: true, body: body as T }
  return { ok: false, error: errorKey(body?.error) }
}

/** The tags workloads run first, then the registry's order. */
export function orderTags(items: TagItem[], inUse: Set<string>): TagItem[] {
  return [...items.filter(t => inUse.has(t.name)), ...items.filter(t => !inUse.has(t.name))]
}

function Tags({ registry, repo, inUse }: { registry: RegistryPublic; repo: RepoItem; inUse: Set<string> }) {
  const t = useTranslations('kubernetes.registries')
  const [tags, setTags] = useState<Listing<TagItem> | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void getJson<Listing<TagItem>>(`/api/v1/k8s/registries/${registry.id}/tags?ref=${encodeURIComponent(repo.ref)}`).then(r => {
      if (!live) return
      if (r.ok) setTags(r.body)
      else setError(r.error)
    })
    return () => { live = false }
  }, [registry.id, repo.ref])
  if (error) return <Alert severity='error' sx={{ py: 0 }}>{t(`errors.${error}`)}</Alert>
  if (!tags) return <CircularProgress size={16} />
  if (!tags.items.length) return <Typography variant='body2' color='text.secondary'>{t('repos.noTags')}</Typography>
  return (
    <Box>
      {/* A repository can carry hundreds of tags: a bounded, scrollable area. */}
      <Stack direction='row' useFlexGap flexWrap='wrap' spacing={0.5} alignItems='center' sx={{ maxHeight: 132, overflowY: 'auto', py: 0.25 }}>
        {orderTags(tags.items, inUse).map(tag => (
          <Chip
            key={`${tag.name}-${tag.digest ?? ''}`} size='small' variant='outlined' label={tag.name}
            color={inUse.has(tag.name) ? 'primary' : 'default'}
            title={[inUse.has(tag.name) ? t('repos.tagInUse') : '', tag.digest, tag.updatedAt].filter(Boolean).join(' · ') || undefined}
          />
        ))}
      </Stack>
      {tags.truncated && <Typography variant='caption' color='text.secondary'>{t('repos.tagsTruncated', { count: tags.items.length })}</Typography>}
    </Box>
  )
}

function Uses({ uses }: { uses: ImageUse[] }) {
  const t = useTranslations('kubernetes.registries')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0])
  if (!uses.length) return <Typography variant='body2' color='text.secondary'>{t('repos.unused')}</Typography>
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
            <TableCell>{u.clusterName}</TableCell>
            <TableCell>{u.namespace}</TableCell>
            <TableCell>{t(`uses.kinds.${u.kind}`)} {u.name}</TableCell>
            <TableCell>{u.container}</TableCell>
            <TableCell>{u.tag ?? u.digest ?? 'latest'}</TableCell>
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
  if (!repos) return <Box sx={{ py: 1 }}><CircularProgress size={18} /></Box>

  return (
    <Stack spacing={1}>
      <Stack direction='row' spacing={1.5} alignItems='center'>
        <TextField
          size='small' value={q} onChange={e => { setQ(e.target.value); setPage(0) }} placeholder={t('repos.search')}
          sx={{ width: 260 }}
          slotProps={{
            htmlInput: { 'aria-label': t('repos.search') },
            input: { startAdornment: <InputAdornment position='start'><i className='ri-search-line' style={{ fontSize: 16 }} /></InputAdornment> },
          }}
        />
        <Typography variant='body2' color='text.secondary' sx={{ flex: 1 }}>
          {t('repos.count', { count: repos.items.length })}
          {repos.truncated ? ` ${t('repos.truncated')}` : ''}
        </Typography>
        {usage && (
          <Typography variant='caption' color='text.secondary'>{t('repos.usageRead', { ago: formatChecked(usage.readAt) || '0s' })}</Typography>
        )}
        <IconButton size='small' onClick={() => { void refreshUsage() }} disabled={usageLoading} title={t('repos.refreshUsage')} aria-label={t('repos.refreshUsage')}>
          {usageLoading ? <CircularProgress size={14} /> : <i className='ri-refresh-line' style={{ fontSize: 16 }} />}
        </IconButton>
      </Stack>
      {failed.length > 0 && (
        <Alert severity='warning' sx={{ py: 0 }}>
          {t('repos.clustersFailed', { clusters: failed.map(c => c.clusterName).join(', ') })}
        </Alert>
      )}
      {partial && <Alert severity='info' sx={{ py: 0 }}>{t('repos.clustersPartial')}</Alert>}
      {filtered.length === 0 ? (
        <Typography variant='body2' color='text.secondary' sx={{ py: 1 }}>{t(repos.items.length ? 'repos.noMatch' : 'repos.empty')}</Typography>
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
                      <Stack direction='row' spacing={1} alignItems='center'>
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
                            <Typography variant='caption' color='text.secondary'>{t('repos.tags')}</Typography>
                            <Tags registry={registry} repo={repo} inUse={new Set(uses.map(u => u.tag ?? 'latest'))} />
                          </Box>
                          <Box>
                            <Typography variant='caption' color='text.secondary'>{t('repos.usedBy')}</Typography>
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
