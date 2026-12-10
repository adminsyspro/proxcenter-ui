import { useSWRFetch } from './useSWRFetch'
import { usePermittedUrl } from './usePermittedUrl'

export function useJobs(enabled: boolean, refreshInterval?: number) {
  return useSWRFetch(
    usePermittedUrl(enabled ? '/api/v1/orchestrator/jobs' : null, 'tasks.view'),
    { refreshInterval }
  )
}
