import { AuthenticationV1Api, AuthorizationV1Api } from '@kubernetes/client-node'

import { subjectOf, type K8sSubject } from '../license/nodeAccess'
import { buildKubeClient, type BuildKubeClientInput } from './client'

export interface NodeAccess {
  /** The cluster answered the review. */
  reachable: boolean
  /** The kubeconfig may list and get the nodes; null when the cluster did not answer. */
  allowed: boolean | null
  /** Who the kubeconfig is (SelfSubjectReview, Kubernetes 1.28+); null when unknown. */
  subject: K8sSubject | null
}

const UNREACHABLE: NodeAccess = { reachable: false, allowed: null, subject: null }

/**
 * Asks the cluster what the kubeconfig may do on the nodes (two
 * SelfSubjectAccessReviews: list and get) and who it is, with the client of
 * the health probe. Read when a probe could not count the nodes, to say why.
 */
export async function readNodeAccess(input: BuildKubeClientInput): Promise<NodeAccess> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return UNREACHABLE
  const authz = built.makeApiClient(AuthorizationV1Api)
  const authn = built.makeApiClient(AuthenticationV1Api)
  const review = (verb: 'list' | 'get') => authz.createSelfSubjectAccessReview({
    body: { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: { verb, resource: 'nodes' } } },
  })
  const [list, get, who] = await Promise.allSettled([
    review('list'),
    review('get'),
    authn.createSelfSubjectReview({ body: { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' } }),
  ])
  if (list.status === 'rejected' || get.status === 'rejected') return UNREACHABLE
  return {
    reachable: true,
    allowed: list.value?.status?.allowed === true && get.value?.status?.allowed === true,
    subject: who.status === 'fulfilled' ? subjectOf(who.value?.status?.userInfo?.username) : null,
  }
}
