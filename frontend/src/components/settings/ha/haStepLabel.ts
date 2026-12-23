// The orchestrator names the steps of its rolling runs in English (phase
// names of internal/ha/upgrade.go and images.go): these are the ones with a
// translation under `ha.steps`.
const STEP_KEYS = {
  'pre-flight checks': 'checks',
  'certificates and credentials': 'certificates',
  'database roles': 'roles',
  'PostgreSQL TLS and access rules': 'postgres',
  'etcd peer TLS': 'etcdTls',
  'HAProxy and keepalived checks': 'proxyChecks',
  'Patroni, node by node': 'patroni',
  'application services, node by node': 'services',
  'closing the legacy access': 'legacy',
  'etcd, node by node': 'etcd',
  'HAProxy, node by node': 'haproxy',
  'key-encrypting key settings, node by node': 'keySettings'
} as const

type StepKey = `steps.${(typeof STEP_KEYS)[keyof typeof STEP_KEYS]}`

/** The step name in the language of the interface, or as sent when unknown. */
export function haStepLabel(label: string, t: (key: StepKey) => string): string {
  return Object.hasOwn(STEP_KEYS, label) ? t(`steps.${STEP_KEYS[label as keyof typeof STEP_KEYS]}`) : label
}
