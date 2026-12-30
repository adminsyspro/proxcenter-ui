export const SEARCH_DEBOUNCE_MS = 400
export const CATALOG_PAGE = 20
/** Fewest characters a search needs before the catalog is asked. */
export const MIN_SEARCH_LENGTH = 2

/** The display names of the GitOps tools a cluster may run. */
export const TOOL_NAMES = { argocd: 'Argo CD', flux: 'Flux' } as const

export type CatalogErrorKey = 'unreachable' | 'rateLimited' | 'generic'

/** The translated key of a catalog failure. */
export function catalogErrorKey(code: string): CatalogErrorKey {
  if (code === 'catalog_unreachable') return 'unreachable'
  if (code === 'catalog_rate_limited') return 'rateLimited'
  return 'generic'
}

/** The GitOps tools the cluster runs, each once. */
export function gitopsTools(list: { rows: { tool: 'argocd' | 'flux' }[] } | null): ('argocd' | 'flux')[] {
  const found = new Set<'argocd' | 'flux'>()
  for (const r of list?.rows ?? []) found.add(r.tool)
  return (['argocd', 'flux'] as const).filter(tool => found.has(tool))
}

export function catalogSearchPath(clusterId: string, text: string, page: number, official: boolean, verified: boolean): string {
  const q = new URLSearchParams({ q: text.trim(), page: String(page + 1) })
  if (official) q.set('official', 'true')
  if (verified) q.set('verified', 'true')
  return `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/helm/catalog/search?${q.toString()}`
}
