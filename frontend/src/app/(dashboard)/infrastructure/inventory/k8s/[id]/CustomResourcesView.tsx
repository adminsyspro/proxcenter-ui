'use client'
import { useEffect, useMemo, useState } from 'react'
import { Alert, Box, Checkbox, FormControlLabel, InputAdornment, TextField, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { ColumnDef, KindDef } from '@/lib/k8s/resourceKinds'
import type { ResourceListItem } from '@/lib/k8s/types'
import { useK8sResource } from '@/lib/k8s/useK8sResource'
import { panelMessage } from '@/lib/k8s/panelState'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import { crdTool } from '@/lib/k8s/crdTools'
import { ResourceTable } from './ResourceTable'
import { ResourceDrawer } from './ResourceDrawer'
import { ExplorerNav } from './ExplorerNav'
import { KindIcon } from './KindIcon'

/** A CRD as the custom-resources route gives it. */
export interface CrdInfo {
  name: string
  group: string
  version: string
  kind: string
  plural: string
  scope: 'namespaced' | 'cluster'
  columns: { name: string; type: string; jsonPath: string }[]
  /** Objects of this kind (in the namespace chosen, for namespaced kinds); null when unread. */
  count?: number | null
}

export const CUSTOM_ICON = 'ri-puzzle-2-line'
export const crdKind = (c: CrdInfo) => `cr:${c.group}/${c.version}/${c.plural}`

/** The explorer's table definition of a custom kind: name, namespace, the CRD's columns, age. */
export function kindOfCrd(c: CrdInfo): KindDef {
  const columns: ColumnDef[] = [
    { key: 'name', header: 'name', type: 'text' },
    ...(c.scope === 'namespaced' ? [{ key: 'namespace', header: 'namespace', type: 'text' } as ColumnDef] : []),
    ...c.columns.map((col, i): ColumnDef => ({
      key: `col${i}`, header: `col${i}`, title: col.name,
      type: col.type === 'integer' || col.type === 'number' ? 'number' : col.type === 'date' ? 'age' : 'text',
    })),
    { key: 'createdAt', header: 'age', type: 'age', sortKey: 'createdAt' },
  ]
  return { apiKind: crdKind(c) as KindDef['apiKind'], label: c.kind, scope: c.scope, navGroup: 'custom', icon: CUSTOM_ICON, columns }
}

/** The objects of one CRD: the table and the drawer of the explorer. */
function CustomObjects({ clusterId, crd, namespace, canManage }: { clusterId: string; crd: CrdInfo; namespace: string; canManage: boolean }) {
  const t = useTranslations('kubernetes.explorer')
  const kind = useMemo(() => kindOfCrd(crd), [crd])
  const [selected, setSelected] = useState<ResourceListItem | null>(null)
  const { items, truncated, status } = useK8sResource(clusterId, kind.apiKind, crd.scope === 'namespaced' && namespace ? namespace : undefined)
  const msg = panelMessage({ status, truncated })
  return (
    <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 1 }}>
        {crd.kind} <Typography component="span" variant="caption" sx={{ color: 'text.secondary' }}>{`${crd.group}/${crd.version}`}</Typography>
      </Typography>
      {msg && <Alert severity={msg.tone} sx={{ mb: 1 }}>{t(`msg.${msg.key}`)}</Alert>}
      {status === 'loading' && <K8sLoading />}
      {status === 'ok' && items.length === 0 && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('empty')}</Typography>}
      {status === 'ok' && items.length > 0 && <ResourceTable key={kind.apiKind} kind={kind} items={items} onRowClick={setSelected} />}
      <ResourceDrawer clusterId={clusterId} kind={kind} item={selected} canManage={canManage} onClose={() => setSelected(null)} compareCandidates={items} />
    </Box>
  )
}

/**
 * The custom resources of a cluster: its CRDs grouped by API group on the
 * left (with a search), the objects of the one chosen on the right.
 */
export function CustomResourcesView({ clusterId, namespace, canManage }: { clusterId: string; namespace: string; canManage: boolean }) {
  const t = useTranslations('kubernetes.customResources')
  const [crds, setCrds] = useState<CrdInfo[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [q, setQ] = useState('')
  const [chosen, setChosen] = useState<string | null>(null)
  const [showEmpty, setShowEmpty] = useState(false)

  useEffect(() => {
    let live = true
    const qs = namespace ? `?namespace=${encodeURIComponent(namespace)}` : ''
    fetch(`/api/v1/k8s/clusters/${clusterId}/custom-resources${qs}`, { cache: 'no-store' })
      .then(async res => (res.ok ? res.json() : null))
      .then((body: { crds?: CrdInfo[] } | null) => {
        if (!live) return
        if (body && Array.isArray(body.crds)) setCrds(body.crds)
        else setFailed(true)
      })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [clusterId, namespace])

  // A kind with no object is noise unless asked for; a kind that could not be counted stays.
  const isEmpty = (c: CrdInfo) => c.count === 0
  const emptyCount = (crds ?? []).filter(isEmpty).length
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const shown = (crds ?? [])
      .filter(c => showEmpty || !isEmpty(c) || c.name === chosen)
      .filter(c => !needle || `${c.kind} ${c.group} ${c.plural} ${crdTool(c.group) ?? ''}`.toLowerCase().includes(needle))
    // One block per tool (MetalLB gathers metallb.io and frrk8s.metallb.io), tools by name, unknown groups after.
    const byTool = new Map<string, { tool: string; known: boolean; groups: Set<string>; crds: CrdInfo[] }>()
    for (const c of shown) {
      const tool = crdTool(c.group)
      const key = tool ?? c.group
      const entry = byTool.get(key) ?? { tool: key, known: !!tool, groups: new Set<string>(), crds: [] }
      entry.groups.add(c.group)
      entry.crds.push(c)
      byTool.set(key, entry)
    }
    return [...byTool.values()]
      .map(e => ({ ...e, crds: [...e.crds].sort((a, b) => a.kind.localeCompare(b.kind)) }))
      .sort((a, b) => Number(b.known) - Number(a.known) || a.tool.localeCompare(b.tool))
  }, [crds, q, showEmpty, chosen])
  const crd = crds?.find(c => c.name === chosen) ?? null

  if (failed) return <Alert severity="warning">{t('readError')}</Alert>
  if (!crds) return <K8sLoading />
  if (crds.length === 0) return <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('none')}</Typography>
  const noneShown = groups.length === 0

  return (
    <Box sx={{ display: 'flex', gap: 2, minHeight: 0, flex: 1 }} data-testid="custom-resources">
      <Box sx={{ width: 280, flexShrink: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <TextField
          size="small" value={q} onChange={e => setQ(e.target.value)} placeholder={t('search')}
          slotProps={{ htmlInput: { 'aria-label': t('search') }, input: { startAdornment: <InputAdornment position="start"><i className="ri-search-line" style={{ fontSize: 16 }} /></InputAdornment> } }}
        />
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mt: 0.5 }}>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('count', { count: crds.length })}</Typography>
          {emptyCount > 0 && (
            <FormControlLabel
              sx={{ mr: 0 }}
              control={<Checkbox size="small" checked={showEmpty} onChange={e => setShowEmpty(e.target.checked)} />}
              label={<Typography variant="caption">{t('showEmpty', { count: emptyCount })}</Typography>}
            />
          )}
        </Box>
        {noneShown && <Typography variant="body2" sx={{ color: 'text.secondary', py: 1 }}>{t(q ? 'noMatch' : 'allEmpty')}</Typography>}
        {/* The explorer's own menu: same group titles, icons and spacing. */}
        <Box sx={{ flex: 1, minHeight: 0, display: 'flex', mt: 0.5 }} data-testid="crd-nav">
          <ExplorerNav
            foldable={false}
            width={280}
            top={[]}
            view={chosen ?? ''}
            onPick={setChosen}
            groups={groups.map(g => ({
              id: g.tool,
              title: g.tool,
              entries: g.crds.map(c => ({ id: c.name, label: c.kind, icon: <KindIcon icon={CUSTOM_ICON} size={16} />, trailing: c.count ?? '?' })),
            }))}
          />
        </Box>
      </Box>
      {crd
        ? <CustomObjects key={crd.name} clusterId={clusterId} crd={crd} namespace={namespace} canManage={canManage} />
        : <Typography variant="body2" sx={{ color: 'text.secondary', pt: 1 }}>{t('choose')}</Typography>}
    </Box>
  )
}
