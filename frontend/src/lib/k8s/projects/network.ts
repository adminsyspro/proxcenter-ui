// A project's network after one of its changes: its namespaces brought in
// step with its isolation (see server/networkIsolation). One resync of a
// project at a time, the project read from the database under the lock: two
// changes racing never end on the older list of namespaces.

import { getProject } from './repository'
import { syncProjectNetwork, type NetworkError } from '../server/networkIsolation'
import type { BuildKubeClientInput } from '../server/client'

/**
 * Re-applies a project's isolation (and its "same project" rules when its
 * namespaces changed, `removed` losing both). Nothing to do for a project
 * without isolation whose namespaces did not change.
 */
const running = new Map<string, Promise<unknown>>()

/** Runs `fn` after the ones queued under `key`, in this process. */
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (running.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn)
  const tail = run.catch(() => undefined)
  running.set(key, tail)
  void tail.then(() => { if (running.get(key) === tail) running.delete(key) })
  return run
}

export async function resyncProject(
  tenantId: string,
  clusterId: string,
  projectId: string,
  input: BuildKubeClientInput,
  opts: { membershipChanged?: boolean; removed?: string[]; force?: boolean } = {},
): Promise<NetworkError[]> {
  return serialized(`${clusterId}:${projectId}`, async () => {
    const project = await getProject(tenantId, clusterId, projectId)
    if (!project) return []
    if (!project.networkIsolation && !opts.membershipChanged && !opts.force) return []
    const r = await syncProjectNetwork(input, project, { membershipChanged: opts.membershipChanged, removed: opts.removed })
    return r.errors
  })
}
