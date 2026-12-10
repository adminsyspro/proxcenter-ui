import { CoreV1Api, type V1Pod } from '@kubernetes/client-node'
import type { SanitizedCredential } from '../types'
import { buildKubeClient, type BuildKubeClientInput } from '../server/client'
import { withDeadline } from '../server/integrations'
import { runInPod } from './podExec'

// Whether a container has a shell, known before the terminal or the files
// are offered: `sh -c "exit 0"`, then bash when sh is missing. An image does
// not change, so the answer is kept by image digest and each image is probed
// once for the life of the server.

export type ShellState = 'sh' | 'bash' | 'none'

export interface ProbeContainer {
  namespace: string
  pod: string
  container: string
  imageId: string
}

const PROBE_TIMEOUT_MS = 8_000
const PARALLEL = 4
const CACHE_MAX = 5_000
const NOT_FOUND = /executable file not found|no such file or directory|exec format error/i

const cache = new Map<string, ShellState>()
const inFlight = new Map<string, Promise<ShellState | null>>()

export function resetShellCache() {
  cache.clear()
  inFlight.clear()
}

/** true: the shell ran; false: the runtime found no such executable; null: the probe could not tell. */
async function hasShell(cred: SanitizedCredential, target: ProbeContainer, shell: 'sh' | 'bash'): Promise<boolean | null> {
  const o = await runInPod(cred, { namespace: target.namespace, pod: target.pod, container: target.container }, [shell, '-c', 'exit 0'], { maxBytes: 1024, timeoutMs: PROBE_TIMEOUT_MS })
  if (o.exitCode === 0) return true
  if (NOT_FOUND.test(o.failure ?? '')) return false
  return null
}

async function probeOne(cred: SanitizedCredential, target: ProbeContainer): Promise<ShellState | null> {
  const sh = await hasShell(cred, target, 'sh')
  if (sh === null) return null
  if (sh) return 'sh'
  const bash = await hasShell(cred, target, 'bash')
  if (bash === null) return null
  return bash ? 'bash' : 'none'
}

function remember(imageId: string, state: ShellState) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  cache.set(imageId, state)
}

/** The shell of each container, keyed `namespace/pod/container`; a container the probe could not tell about is left out. */
export async function probeShells(cred: SanitizedCredential, containers: ProbeContainer[]): Promise<Record<string, ShellState>> {
  const byImage = new Map<string, ProbeContainer>()
  for (const c of containers) if (!cache.has(c.imageId) && !byImage.has(c.imageId)) byImage.set(c.imageId, c)

  const queue = [...byImage.values()]
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const target = next
      let p = inFlight.get(target.imageId)
      if (!p) {
        p = probeOne(cred, target).finally(() => inFlight.delete(target.imageId))
        inFlight.set(target.imageId, p)
      }
      const state = await p
      if (state) remember(target.imageId, state)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker))

  const out: Record<string, ShellState> = {}
  for (const c of containers) {
    const state = cache.get(c.imageId)
    if (state) out[`${c.namespace}/${c.pod}/${c.container}`] = state
  }
  return out
}

/** The running containers of the pods named, with the digest of their image. */
export function runningContainers(pods: V1Pod[], names: Set<string>): ProbeContainer[] {
  const out: ProbeContainer[] = []
  for (const p of pods) {
    const pod = p.metadata?.name ?? ''
    if (!names.has(pod)) continue
    for (const s of p.status?.containerStatuses ?? []) {
      if (!s.state?.running || !s.imageID) continue
      out.push({ namespace: p.metadata?.namespace ?? '', pod, container: s.name, imageId: s.imageID })
    }
  }
  return out
}

/** The shells of the running containers of the pods named in one namespace; nothing when the pods cannot be read. */
export async function namespaceShells(access: { credential: SanitizedCredential; input: BuildKubeClientInput }, namespace: string, names: Set<string>): Promise<Record<string, ShellState>> {
  const built = buildKubeClient(access.input)
  if (!built.ok || !built.makeApiClient) return {}
  const pods = await withDeadline(built.makeApiClient(CoreV1Api).listNamespacedPod({ namespace })).then(r => r.items).catch(() => null)
  if (!pods) return {}
  return probeShells(access.credential, runningContainers(pods, names))
}
