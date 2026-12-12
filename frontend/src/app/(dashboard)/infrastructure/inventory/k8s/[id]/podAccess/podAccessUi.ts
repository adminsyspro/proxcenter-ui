import type { ResourceListItem } from '@/lib/k8s/types'
import type { ShellState } from '@/lib/k8s/podAccess/shellProbe'

export type { ShellState }
/** The shell of each container, keyed `namespace/pod/container`, as the shells route answers it. */
export type PodShells = Readonly<Record<string, ShellState>>

export type PodAccessMode = 'terminal' | 'files'

export const SHELLS = ['sh', 'bash', 'ash'] as const
export const FILE_PAGE_SIZES = [25, 50, 100]

/** The containers of a pod row (summary.containers, comma-separated). */
export function containersOf(item: ResourceListItem): string[] {
  const raw = item.summary?.['containers'] ?? ''
  return raw ? raw.split(',').filter(Boolean) : []
}

/** Only a running pod has a container to open. */
export function podIsRunning(item: ResourceListItem): boolean {
  return item.summary?.['phase'] === 'Running'
}

export function shellOf(shells: PodShells | undefined, item: ResourceListItem, container: string): ShellState | undefined {
  return shells?.[`${item.namespace}/${item.name}/${container}`]
}

/** The files need sh, the terminal any shell; a container the probe could not tell about stays open. */
export function containerCanOpen(mode: PodAccessMode, shell: ShellState | undefined): boolean {
  if (!shell) return true
  return mode === 'files' ? shell === 'sh' : shell !== 'none'
}

/** A pod opens when one of its containers does. */
export function podCanOpen(mode: PodAccessMode, item: ResourceListItem, shells: PodShells | undefined): boolean {
  const containers = containersOf(item)
  return containers.length === 0 || containers.some(c => containerCanOpen(mode, shellOf(shells, item, c)))
}

/** The container a dialog opens first: the first one that can. */
export function firstOpenable(mode: PodAccessMode, item: ResourceListItem, shells: PodShells | undefined): string {
  const containers = containersOf(item)
  return containers.find(c => containerCanOpen(mode, shellOf(shells, item, c))) ?? containers[0] ?? ''
}

const KNOWN_ERRORS = new Set([
  'pod_access_disabled', 'shell_not_found', 'container_not_found', 'container_not_running', 'blocked', 'unresolved',
  'not_found', 'not_a_directory', 'not_a_file', 'no_shell', 'too_large', 'forbidden', 'unreachable', 'timeout',
])

/** The translated key of an error the pod routes answer. */
export function podErrorKey(code: string | null | undefined): string {
  return KNOWN_ERRORS.has(code ?? '') ? (code as string) : 'failed'
}

/** The path's segments as breadcrumbs: [{ name, path }], the root first. */
export function breadcrumbs(path: string): { name: string; path: string }[] {
  const parts = path.split('/').filter(Boolean)
  return [{ name: '/', path: '/' }, ...parts.map((name, i) => ({ name, path: `/${parts.slice(0, i + 1).join('/')}` }))]
}

export function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

export function parentPath(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts.length <= 1 ? '/' : `/${parts.slice(0, -1).join('/')}`
}

export const ENTRY_ICON: Record<string, string> = {
  directory: 'ri-folder-3-line',
  file: 'ri-file-text-line',
  symlink: 'ri-links-line',
  other: 'ri-file-unknow-line',
}

export function filesQuery(target: { namespace: string; pod: string; container: string }, path: string): string {
  return new URLSearchParams({ namespace: target.namespace, pod: target.pod, container: target.container, path }).toString()
}

/** A directory opens; so does a link, which most often points at one (the listing says when it does not). */
export function opensAsDirectory(type: string): boolean {
  return type === 'directory' || type === 'symlink'
}
