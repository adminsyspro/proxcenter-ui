import { useSWRFetch } from './useSWRFetch'
import { useRefreshInterval } from './useRefreshInterval'
import { usePermittedUrl } from './usePermittedUrl'

export function useTaskEvents(limit = 50) {
  const refreshInterval = useRefreshInterval(30000)
  return useSWRFetch(usePermittedUrl(`/api/v1/events?limit=${limit}&source=tasks`, 'connection.view'), { refreshInterval })
}
