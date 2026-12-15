/**
 * The Kubernetes "baseline" Pod Security level, checked on an object before
 * ProxCenter applies it for a project member. The apply is made with
 * ProxCenter's own cluster credential: a pod that shares the host's
 * namespaces, runs privileged or mounts the host's disk would take the member
 * out of the project's namespaces onto the node. The namespace's Pod Security
 * admission is the guard of record; this is the second one, for what goes
 * through ProxCenter.
 */

type Obj = Record<string, any>

// Capabilities a baseline container may add (Pod Security Standards).
const BASELINE_CAPABILITIES = new Set([
  'AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD',
  'NET_BIND_SERVICE', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT',
])

/** The pod spec an object carries: a Pod's, a workload's template, a CronJob's job template. */
function podSpecOf(o: Obj): Obj | null {
  const spec = o?.spec
  if (!spec || typeof spec !== 'object') return null
  if (o.kind === 'Pod') return spec
  if (o.kind === 'CronJob') return spec.jobTemplate?.spec?.template?.spec ?? null
  return spec.template?.spec ?? null
}

const CONTAINER_LISTS = ['containers', 'initContainers', 'ephemeralContainers'] as const

function containersOf(spec: Obj): Obj[] {
  return CONTAINER_LISTS.map(key => spec[key])
    .flatMap(list => (Array.isArray(list) ? list : []))
    .filter((c): c is Obj => !!c && typeof c === 'object')
}

/** A field that holds a list, or nothing: anything else there cannot be read here, and is refused rather than passed. */
const notAList = (v: unknown) => v !== undefined && v !== null && !Array.isArray(v)

function containerBreach(c: Obj): string | null {
  const name = String(c.name ?? '?')
  const sc = c.securityContext ?? {}
  if (sc.privileged === true) return `privileged container ${name}`
  if (sc.windowsOptions?.hostProcess === true) return 'Windows host process'
  if (notAList(sc.capabilities?.add)) return `unreadable capabilities on container ${name}`
  if (notAList(c.ports)) return `unreadable ports on container ${name}`
  const added = Array.isArray(sc.capabilities?.add) ? sc.capabilities.add : []
  const extra = added.map(String).find((cap: string) => !BASELINE_CAPABILITIES.has(cap.replace(/^CAP_/, '')))
  if (extra) return `capability ${extra} on container ${name}`
  if (sc.procMount === 'Unmasked') return `unmasked /proc on container ${name}`
  if (sc.seccompProfile?.type === 'Unconfined') return `unconfined seccomp on container ${name}`
  if (sc.appArmorProfile?.type === 'Unconfined') return `unconfined AppArmor on container ${name}`
  const ports = Array.isArray(c.ports) ? c.ports : []
  if (ports.some((p: Obj) => p && Number(p.hostPort) > 0)) return `hostPort on container ${name}`
  return null
}

/**
 * What in the object breaks the baseline level, worded for the refusal
 * ("hostPID", "privileged container web", "hostPath volume data"…); null when
 * nothing does or the object carries no pod.
 */
export function baselineBreach(o: Obj): string | null {
  const spec = podSpecOf(o)
  if (!spec) return null
  for (const host of ['hostNetwork', 'hostPID', 'hostIPC'] as const) {
    if (spec[host] === true) return host
  }
  for (const key of [...CONTAINER_LISTS, 'volumes'] as const) {
    if (notAList(spec[key])) return `unreadable ${key}`
  }
  const psc = spec.securityContext ?? {}
  if (psc.windowsOptions?.hostProcess === true) return 'Windows host process'
  if (psc.seccompProfile?.type === 'Unconfined') return 'unconfined seccomp'
  if (psc.appArmorProfile?.type === 'Unconfined') return 'unconfined AppArmor'
  for (const c of containersOf(spec)) {
    const breach = containerBreach(c)
    if (breach) return breach
  }
  const volumes = Array.isArray(spec.volumes) ? spec.volumes : []
  const hostPath = volumes.find((v: Obj) => v && typeof v === 'object' && v.hostPath)
  if (hostPath) return `hostPath volume ${String(hostPath.name ?? '?')}`
  return null
}
