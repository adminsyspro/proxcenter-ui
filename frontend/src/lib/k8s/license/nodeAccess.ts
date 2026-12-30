// What a kubeconfig needs for the K8S add-on count: read the node list. The
// rest of its access can stay limited to a namespace. Neutral module: the
// import dialog shows the role to apply, the server reads the identity.

export const K8S_NODE_READER_ROLE = 'proxcenter-node-reader'

/** The identity a kubeconfig acts as, as a ClusterRoleBinding names it. */
export type K8sSubject =
  | { kind: 'ServiceAccount'; name: string; namespace: string }
  | { kind: 'User'; name: string }

const SA_PREFIX = 'system:serviceaccount:'

/** The subject of a username read by a SelfSubjectReview; null without one. */
export function subjectOf(username: string | undefined | null): K8sSubject | null {
  if (!username) return null
  if (username.startsWith(SA_PREFIX)) {
    const [namespace, ...rest] = username.slice(SA_PREFIX.length).split(':')
    const name = rest.join(':')
    if (namespace && name) return { kind: 'ServiceAccount', name, namespace }
  }
  return { kind: 'User', name: username }
}

// A value the cluster gave (a user name): quoted so nothing in it changes the YAML.
const q = (s: string) => JSON.stringify(s)

function subjectYaml(subject: K8sSubject | null): string {
  if (!subject) return '  - kind: ServiceAccount\n    name: <service-account>\n    namespace: <namespace>'
  if (subject.kind === 'ServiceAccount') return `  - kind: ServiceAccount\n    name: ${q(subject.name)}\n    namespace: ${q(subject.namespace)}`
  return `  - kind: User\n    apiGroup: rbac.authorization.k8s.io\n    name: ${q(subject.name)}`
}

/** A read-only ClusterRole on the nodes (get, list) and its binding to the kubeconfig's identity (placeholders when unknown). */
export function nodeReaderRbacYaml(subject: K8sSubject | null): string {
  return [
    'apiVersion: rbac.authorization.k8s.io/v1',
    'kind: ClusterRole',
    'metadata:',
    `  name: ${K8S_NODE_READER_ROLE}`,
    'rules:',
    '  - apiGroups: [""]',
    '    resources: ["nodes"]',
    '    verbs: ["get", "list"]',
    '---',
    'apiVersion: rbac.authorization.k8s.io/v1',
    'kind: ClusterRoleBinding',
    'metadata:',
    `  name: ${K8S_NODE_READER_ROLE}`,
    'roleRef:',
    '  apiGroup: rbac.authorization.k8s.io',
    '  kind: ClusterRole',
    `  name: ${K8S_NODE_READER_ROLE}`,
    'subjects:',
    subjectYaml(subject),
  ].join('\n')
}
