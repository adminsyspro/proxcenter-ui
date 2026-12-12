import { useSWRFetch } from './useSWRFetch'
import { useRefreshInterval } from './useRefreshInterval'
import { usePermittedUrl } from './usePermittedUrl'

export function useChanges(params?: {
  limit?: number
  offset?: number
  resourceType?: string
  connectionId?: string
  action?: string
  resourceId?: string
  node?: string
  from?: string
  to?: string
}) {
  const refreshInterval = useRefreshInterval(30000)
  const searchParams = new URLSearchParams()

  if (params?.limit) searchParams.set('limit', String(params.limit))
  if (params?.offset) searchParams.set('offset', String(params.offset))
  if (params?.resourceType) searchParams.set('resourceType', params.resourceType)
  if (params?.connectionId) searchParams.set('connectionId', params.connectionId)
  if (params?.action) searchParams.set('action', params.action)
  if (params?.resourceId) searchParams.set('resourceId', params.resourceId)
  if (params?.node) searchParams.set('node', params.node)
  if (params?.from) searchParams.set('from', params.from)
  if (params?.to) searchParams.set('to', params.to)

  const query = searchParams.toString()

  return useSWRFetch(usePermittedUrl(`/api/v1/changes${query ? `?${query}` : ''}`, 'connection.view'), { refreshInterval })
}

export function useRecentChanges(limit = 10) {
  const refreshInterval = useRefreshInterval(60000)

  return useSWRFetch(usePermittedUrl(`/api/v1/changes/recent?limit=${limit}`, 'connection.view'), { refreshInterval })
}
