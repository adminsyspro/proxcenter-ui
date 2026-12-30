// The applications of a cluster (lib/k8s/applications/model): six lists read
// at once, capped, then grouped. All or nothing: without one list (Services,
// say) every application would be described wrongly.

import { AppsV1Api, BatchV1Api, CoreV1Api } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { classifyK8sError, type K8sErrorCode } from './errors'
import { buildApplications, type Application } from '../applications/model'

/** Objects read per kind; `truncated` names the kinds that had more. */
export const APPLICATIONS_LIST_CAP = 500
/** Pages of Jobs read at most: the runs of CronJobs (left out later) would fill one page alone. */
export const JOB_PAGES = 4
const PER_CALL_TIMEOUT_MS = 10_000

function withDeadline<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${PER_CALL_TIMEOUT_MS}ms deadline`)), PER_CALL_TIMEOUT_MS)
    void p.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
  })
}

type Page = { items: any[]; metadata?: any }

/** Up to JOB_PAGES pages of a list, as one; `metadata._continue` set when there were more. */
async function listPages(read: (token?: string) => Promise<Page>, token?: string, left = JOB_PAGES): Promise<Page> {
  // Each page needs the previous one's token: read one, then the rest.
  const page = await withDeadline(read(token))
  const next: string | undefined = page.metadata?._continue || undefined
  if (!next || left <= 1) return { items: page.items ?? [], metadata: { _continue: next } }
  const rest = await listPages(read, next, left - 1)
  return { items: [...(page.items ?? []), ...rest.items], metadata: rest.metadata }
}

export interface ApplicationList {
  applications: Application[]
  truncated: string[]
}

export async function listApplications(input: BuildKubeClientInput): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: ApplicationList }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const apps = built.makeApiClient(AppsV1Api)
  const batch = built.makeApiClient(BatchV1Api)
  const core = built.makeApiClient(CoreV1Api)
  const page = { limit: APPLICATIONS_LIST_CAP }
  const reads: [string, () => Promise<{ items: any[]; metadata?: any }>][] = [
    ['deployment', () => apps.listDeploymentForAllNamespaces(page)],
    ['statefulset', () => apps.listStatefulSetForAllNamespaces(page)],
    ['daemonset', () => apps.listDaemonSetForAllNamespaces(page)],
    ['cronjob', () => batch.listCronJobForAllNamespaces(page)],
    ['job', () => listPages(token => batch.listJobForAllNamespaces(token ? { ...page, _continue: token } : page))],
    ['service', () => core.listServiceForAllNamespaces(page)],
  ]
  let lists: { items: any[]; metadata?: any }[]
  try {
    lists = await Promise.all(reads.map(([, read]) => withDeadline(read())))
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
  const [deployments, statefulsets, daemonsets, cronjobs, jobs, services] = lists.map(l => l.items ?? [])
  return {
    ok: true,
    value: {
      applications: buildApplications({ deployments, statefulsets, daemonsets, cronjobs, jobs, services }),
      truncated: reads.filter((_, i) => lists[i].metadata?._continue).map(([kind]) => kind),
    },
  }
}
