import { describe, expect, it } from 'vitest'
import { CATALOG_PAGE, SEARCH_DEBOUNCE_MS, catalogErrorKey, catalogSearchPath, gitopsTools } from './catalogUi'

describe('catalogUi', () => {
  it('keeps the spec values', () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(400)
    expect(CATALOG_PAGE).toBe(20)
  })

  it('maps the catalog error codes to a message key', () => {
    expect(catalogErrorKey('catalog_unreachable')).toBe('unreachable')
    expect(catalogErrorKey('catalog_rate_limited')).toBe('rateLimited')
    expect(catalogErrorKey('orchestrator_unavailable')).toBe('generic')
    expect(catalogErrorKey('')).toBe('generic')
  })

  it('lists each GitOps tool once, in a stable order', () => {
    expect(gitopsTools(null)).toEqual([])
    expect(gitopsTools({ rows: [] })).toEqual([])
    expect(gitopsTools({ rows: [{ tool: 'flux' }, { tool: 'argocd' }, { tool: 'flux' }, { tool: 'argocd' }] })).toEqual(['argocd', 'flux'])
  })

  it('encodes the search and turns the page into a 1-based number', () => {
    expect(catalogSearchPath('c 1', ' a&b #é ', 2, true, false)).toBe('/api/v1/k8s/clusters/c%201/helm/catalog/search?q=a%26b+%23%C3%A9&page=3&official=true')
    expect(catalogSearchPath('c1', 'grafana', 0, false, true)).toBe('/api/v1/k8s/clusters/c1/helm/catalog/search?q=grafana&page=1&verified=true')
  })
})
