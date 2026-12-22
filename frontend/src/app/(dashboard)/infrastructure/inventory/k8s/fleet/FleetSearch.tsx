'use client'
import { useEffect, useState } from 'react'
import { Box, ClickAwayListener, InputAdornment, MenuItem, Pagination, Paper, Popper, Select, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { FleetObject } from '@/lib/k8s/fleet'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { KindIcon } from '../[id]/KindIcon'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'

const PAGE_SIZE = 10
const FETCH_LIMIT = 100
const DELAY_MS = 300
/** The kinds the sweep indexes, in the explorer's names. */
const KINDS = ['pod', 'deployment', 'statefulset', 'daemonset', 'job', 'cronjob', 'service', 'ingress', 'configmap', 'pvc', 'node', 'namespace']

type Found = { objects: FleetObject[]; more: boolean; incomplete: string[] } | null

/** Find an object by name in every cluster of the tenant, from the sweep's index; a result opens it. */
export function FleetSearch({ onOpen }: { onOpen: (o: FleetObject) => void }) {
  const t = useTranslations('kubernetes.fleet')
  const tKind = useTranslations('kubernetes.explorer.kind')
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null)
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  // The last answer, with the query it answered: a shorter query shows none.
  const [answer, setAnswer] = useState<{ q: string; found: Found }>({ q: '', found: null })
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState(1)

  useEffect(() => {
    const query = q.trim()
    if (query.length < 2) return
    const ac = new AbortController()
    const id = setTimeout(() => {
      const p = new URLSearchParams({ q: query, ...(kind ? { kind } : {}), limit: String(FETCH_LIMIT) })
      fetch(`/api/v1/k8s/fleet/search?${p.toString()}`, { signal: ac.signal })
        .then(r => (r.ok ? r.json() : null))
        .then(b => { setAnswer({ q: query, found: b ? { objects: b.objects ?? [], more: !!b.more, incomplete: Array.isArray(b.incomplete) ? b.incomplete : [] } : { objects: [], more: false, incomplete: [] } }); setPage(1); setOpen(true) })
        .catch(() => {})
    }, DELAY_MS)
    return () => { clearTimeout(id); ac.abort() }
  }, [q, kind])

  const found = q.trim().length >= 2 ? answer.found : null
  const kindLabel = (k: string) => (tKind.has(k) ? tKind(k) : k)
  // One object of a kind: "Deployment", not the explorer's "Deployments".
  const kindOne = (k: string) => (t.has(`kindOne.${k}`) ? t(`kindOne.${k}`) : kindLabel(k))
  const objects = found?.objects ?? []
  const pages = Math.max(1, Math.ceil(objects.length / PAGE_SIZE))

  return (
    <ClickAwayListener onClickAway={() => setOpen(false)}>
      <Box ref={setAnchor} sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
        <TextField
          size="small" value={q} placeholder={t('search')} onChange={e => setQ(e.target.value)} onFocus={() => { if (found) setOpen(true) }}
          sx={{ width: 260 }}
          slotProps={{ htmlInput: { 'aria-label': t('search') }, input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" /></InputAdornment> } }}
        />
        <Select size="small" value={kind} displayEmpty onChange={e => setKind(e.target.value)} inputProps={{ 'aria-label': t('anyKind') }} sx={{ ...SMALL_SELECT_SX, minWidth: 140 }}
          renderValue={v => (v ? kindLabel(v) : t('anyKind'))}>
          <MenuItem value="">{t('anyKind')}</MenuItem>
          {KINDS.map(k => <MenuItem key={k} value={k}>{kindLabel(k)}</MenuItem>)}
        </Select>
        <Popper open={open && !!found} anchorEl={anchor} placement="bottom-start" sx={{ zIndex: 1300 }}>
          <Paper variant="outlined" sx={{ mt: 0.5, width: 520, maxWidth: '90vw', p: 1 }}>
            {objects.length === 0 && <Typography variant="body2" sx={{ color: 'text.secondary', p: 1 }}>{t('searchNone')}</Typography>}
            {objects.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(o => {
              const kd = kindByApiKind(o.kind)
              return (
                <Box
                  key={`${o.clusterId}/${o.kind}/${o.namespace ?? ''}/${o.name}`}
                  role="button" tabIndex={0}
                  aria-label={`${o.name}, ${kindOne(o.kind)}, ${o.clusterName ?? o.clusterId}`}
                  onClick={() => { setOpen(false); onOpen(o) }}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(false); onOpen(o) } }}
                  sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1, py: 0.5, borderRadius: 1, cursor: 'pointer', minWidth: 0, '&:hover, &:focus-visible': { bgcolor: 'action.hover', outline: 'none' } }}
                >
                  <Box sx={{ display: 'flex', flexShrink: 0, color: 'text.secondary' }}><KindIcon icon={kd?.icon ?? 'ri-circle-line'} iconImg={kd?.iconImg} size={15} /></Box>
                  <Typography variant="body2" noWrap sx={{ fontWeight: 600, minWidth: 0 }}>{o.name}</Typography>
                  <Typography variant="caption" noWrap sx={{ color: 'text.secondary', flex: 1, minWidth: 0 }}>{[o.namespace, kindOne(o.kind)].filter(Boolean).join(' · ')}</Typography>
                  <Typography variant="caption" noWrap sx={{ flexShrink: 0 }}>{o.clusterName ?? o.clusterId}</Typography>
                </Box>
              )
            })}
            {found?.more && <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', px: 1, pt: 0.5 }}>{t('searchMore')}</Typography>}
            {!!found?.incomplete.length && <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', px: 1, pt: 0.5 }}>{t('searchIncomplete', { clusters: found.incomplete.join(', ') })}</Typography>}
            {pages > 1 && <Box sx={{ display: 'flex', justifyContent: 'flex-end', pt: 0.5 }}><Pagination size="small" count={pages} page={page} onChange={(_, n) => setPage(n)} /></Box>}
          </Paper>
        </Popper>
      </Box>
    </ClickAwayListener>
  )
}
