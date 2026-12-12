import { useSWRFetch } from './useSWRFetch'
import { useRefreshInterval } from './useRefreshInterval'
import { usePermittedUrl } from './usePermittedUrl'

export function useRunningTasks() {
  const refreshInterval = useRefreshInterval(15000)
  return useSWRFetch(usePermittedUrl('/api/v1/tasks/running', 'connection.view'), { refreshInterval, dedupingInterval: 10000 })
}
