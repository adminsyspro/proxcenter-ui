// The refusals of a YAML apply the dialogs word themselves (kubernetes.yaml.error): shared by the
// YAML dialog and the deployment form, which both apply through the same route.

const KNOWN = [
  'invalid_yaml', 'too_large', 'too_many', 'not_an_object', 'not_one_object', 'other_object', 'out_of_project', 'pod_security', 'forbidden', 'not_found', 'unreachable', 'invalid_request',
  // A project member applies as itself in the cluster: why it cannot, or what its cluster keeps from members.
  'impersonation_off', 'member_read_only', 'read_only_namespace', 'service_type', 'no_rights', 'too_many_namespaces', 'bindings_failed',
] as const

/** The message key of a refusal: the code when it has its own wording, "generic" otherwise. */
export function applyErrorKey(code: unknown): (typeof KNOWN)[number] | 'generic' {
  return (KNOWN as readonly unknown[]).includes(code) ? (code as (typeof KNOWN)[number]) : 'generic'
}
