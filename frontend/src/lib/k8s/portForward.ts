import { isNamespaceRef, isObjectRefName } from './objectRef'

// Reaching a port of a pod or of a Service from one's workstation: the
// `kubectl port-forward` command to run with the kubeconfig of ProxCenter's
// kubectl relay. Nothing is opened by ProxCenter itself: kubectl carries the
// bytes through the relay, which acts as the user in the cluster, lists the
// session and audits it. Pure helpers, shared by the drawer and its dialog.

/** A port kubectl can forward: TCP, with the name the manifest gives it. */
export interface ForwardablePort {
  port: number
  name: string
}

/** What the drawer holds of the resource: its containers (a pod), its detail sections or its list row (a Service). */
export interface PortSource {
  containers?: Array<{ name: string; ports?: string[]; init?: boolean }>
  sections?: Array<{ title: string; table?: { columns: string[]; rows: string[][] } }>
  summary?: Record<string, string>
}

/** The kinds the port-forward action is offered on. */
export type ForwardKind = 'pod' | 'service'

export const isForwardKind = (kind: string): kind is ForwardKind => kind === 'pod' || kind === 'service'

function tcpPort(port: string, protocol: string): number | null {
  if (protocol !== '' && protocol.toUpperCase() !== 'TCP') return null
  if (!/^\d{1,5}$/.test(port)) return null
  const n = Number(port)

  return n >= 1 && n <= 65535 ? n : null
}

/** "http 8080/TCP" or "8080/TCP", as the pod detail writes a container port. */
function containerPort(entry: string): ForwardablePort | null {
  const m = /^(?:(\S+) )?(\d+)\/(\w+)$/.exec(entry.trim())

  if (!m) return null
  const port = tcpPort(m[2], m[3])

  return port === null ? null : { port, name: m[1] ?? '' }
}

function podPorts(source: PortSource): ForwardablePort[] {
  return (source.containers ?? [])
    .filter((c) => !c.init)
    .flatMap((c) => c.ports ?? [])
    .map(containerPort)
    .filter((p): p is ForwardablePort => p !== null)
}

function servicePorts(source: PortSource): ForwardablePort[] {
  const table = source.sections?.find((s) => s.title === 'ports')?.table

  if (table) {
    const col = (name: string) => table.columns.indexOf(name)
    const [iName, iPort, iProto] = [col('name'), col('port'), col('protocol')]

    return table.rows
      .map((row) => ({ port: tcpPort(row[iPort] ?? '', row[iProto] ?? ''), name: row[iName] ?? '' }))
      .filter((p): p is ForwardablePort => p.port !== null)
  }

  return (source.summary?.ports ?? '')
    .split(',')
    .map((entry) => containerPort(entry))
    .filter((p): p is ForwardablePort => p !== null)
}

/** The ports `kubectl port-forward` can reach on a pod or a Service: TCP only, each once. */
export function forwardablePorts(kind: string, source: PortSource): ForwardablePort[] {
  if (!isForwardKind(kind)) return []
  const byPort = new Map<number, ForwardablePort>()

  for (const p of kind === 'pod' ? podPorts(source) : servicePorts(source)) {
    if (!byPort.has(p.port)) byPort.set(p.port, p)
  }

  return [...byPort.values()]
}

/** The local port offered: the same, or above 8000 for one only root may bind (80 gives 8080). */
export function suggestLocalPort(port: number): number {
  return port >= 1024 ? port : 8000 + port
}

/** Whether what the user typed is a port number. */
export function isLocalPort(value: string): boolean {
  return /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535
}

/** What every shell (sh, PowerShell, cmd) reads as one plain word: nothing to quote, nothing to expand. */
const PLAIN_WORD = /^[A-Za-z0-9._-]+$/

/**
 * The file the kubeconfig of the relay is downloaded under, and the one the
 * command names. A cluster is called anything: only letters, digits, ".",
 * "_" and "-" are kept, so the name needs no quoting in any shell.
 */
export function relayKubeconfigFileName(clusterName: string): string {
  const kept = clusterName.replaceAll(/[^A-Za-z0-9._-]+/g, '-')
  // Without a leading or trailing "-" or ".": not an option to kubectl, not a hidden file.
  const edge = (i: number) => kept[i] === '-' || kept[i] === '.'
  let start = 0
  let end = kept.length

  while (start < end && edge(start)) start++
  while (end > start && edge(end - 1)) end--

  return `${kept.slice(start, end) || 'cluster'}-proxcenter.kubeconfig`
}

/**
 * Whether the command can name this resource. Namespace and name come from
 * what a cluster answers, and the command is pasted into a shell: only real
 * Kubernetes names go in, none of which holds a character a shell reads.
 */
export function isForwardableTarget(namespace: string | undefined, name: string): boolean {
  return isNamespaceRef(namespace) && isObjectRefName(name)
}

export interface PortForwardTarget {
  kubeconfigFile: string
  namespace: string
  kind: ForwardKind
  name: string
  localPort: number
  remotePort: number
}

const isPort = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535

/**
 * The command to run on the workstation, or null when a part of it is not a
 * plain word (a made-up resource name, a file name with a space): nothing is
 * quoted, so nothing that would need quoting is written.
 */
export function portForwardCommand(t: PortForwardTarget): string | null {
  if (!isForwardableTarget(t.namespace, t.name) || !PLAIN_WORD.test(t.kubeconfigFile) || !isPort(t.localPort) || !isPort(t.remotePort)) return null
  const target = `${t.kind === 'service' ? 'svc' : 'pod'}/${t.name}`

  return `kubectl --kubeconfig ${t.kubeconfigFile} -n ${t.namespace} port-forward ${target} ${t.localPort}:${t.remotePort}`
}
