// The container a terminal or a file read goes to, as the request names it.

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

/** The shells a terminal may start; anything else is refused. */
export const SHELLS = ['sh', 'bash', 'ash'] as const
export type Shell = (typeof SHELLS)[number]

export interface PodTarget {
  namespace: string
  pod: string
  container: string
}

export function parsePodTarget(raw: { namespace?: unknown; pod?: unknown; container?: unknown }): PodTarget | null {
  const { namespace, pod, container } = raw
  if (typeof namespace !== 'string' || namespace.length > 63 || !DNS_LABEL.test(namespace)) return null
  if (typeof pod !== 'string' || pod.length > 253 || !DNS_SUBDOMAIN.test(pod)) return null
  if (typeof container !== 'string' || container.length > 63 || !DNS_LABEL.test(container)) return null
  return { namespace, pod, container }
}

export function parseShell(raw: unknown): Shell | null {
  if (raw === undefined || raw === null || raw === '') return 'sh'
  return (SHELLS as readonly string[]).includes(raw as string) ? (raw as Shell) : null
}

/** An absolute path inside the container, normalised, never above the root. */
export function parseContainerPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > 4096 || raw.includes('\0')) return null
  const parts: string[] = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}
