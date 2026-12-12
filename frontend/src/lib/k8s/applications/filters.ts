// What the Applications view shows: the explorer's namespace, the system
// toggle, the search and the ticked values of each facet (none ticked = all).
// Pure: no I/O.

import type { AppClass, AppHealth, AppSource, Application, WorkloadKind } from './model'

/** The environment facet's value for an application with none. */
export const NO_ENV = '-'

export interface AppFilters {
  health: AppHealth[]
  class: AppClass[]
  source: AppSource[]
  env: string[]
  /** Show the applications of system namespaces (add-ons). */
  system: boolean
  search: string
  /** The explorer's namespace ('' = all). */
  namespace: string
}

export const EMPTY_FILTERS: AppFilters = { health: [], class: [], source: [], env: [], system: false, search: '', namespace: '' }

const HEALTH_RANK: Record<AppHealth, number> = { unhealthy: 0, degraded: 1, healthy: 2, idle: 3 }

/** The application cut down to one namespace's instance, its figures recomputed. */
function inNamespace(app: Application, namespace: string): Application | null {
  const instances = app.instances.filter(i => i.namespace === namespace)
  if (!instances.length) return null
  const active = instances.filter(i => i.health !== 'idle')
  const health = active.length ? active.reduce((a, b) => (HEALTH_RANK[b.health] < HEALTH_RANK[a.health] ? b : a), active[0]).health : 'idle'
  const workloadCounts: Partial<Record<WorkloadKind, number>> = {}
  for (const w of instances.flatMap(i => i.workloads)) workloadCounts[w.kind] = (workloadCounts[w.kind] ?? 0) + 1
  return {
    ...app,
    instances,
    workloadCounts,
    health,
    ready: instances.reduce((n, i) => n + i.ready, 0),
    desired: instances.reduce((n, i) => n + i.desired, 0),
    envs: [...new Set(instances.map(i => i.env).filter((e): e is string => !!e))],
    versions: [...new Set(instances.flatMap(i => i.versions))].sort((a, b) => a.localeCompare(b)),
  }
}

const envsOf = (a: Application) => (a.envs.length ? a.envs : [NO_ENV])
const ticked = <T>(values: T[], value: T | T[]) => values.length === 0 || (Array.isArray(value) ? value.some(v => values.includes(v)) : values.includes(value))

/** What the search reads in an application: its name, namespaces, workloads, versions, environments. */
function searchText(a: Application): string {
  return [a.name, ...a.envs, ...a.versions, ...a.instances.flatMap(i => [i.namespace, ...i.versions, ...i.workloads.map(w => w.name)])].join('\n').toLowerCase()
}

/** The applications in view before the facets: namespace, system toggle, search. */
function inView(apps: Application[], f: AppFilters): Application[] {
  const q = f.search.trim().toLowerCase()
  return apps
    .map(a => (f.namespace ? inNamespace(a, f.namespace) : a))
    .filter((a): a is Application => a !== null)
    // A namespace chosen in the explorer shows its applications, system or not.
    .filter(a => f.system || !!f.namespace || !a.system)
    .filter(a => !q || searchText(a).includes(q))
}

type FacetName = 'health' | 'class' | 'source' | 'env'

function passes(a: Application, f: AppFilters, skip?: FacetName): boolean {
  return (skip === 'health' || ticked(f.health, a.health))
    && (skip === 'class' || ticked(f.class, a.class))
    && (skip === 'source' || ticked(f.source, a.source))
    && (skip === 'env' || ticked(f.env, envsOf(a)))
}

export function filterApplications(apps: Application[], f: AppFilters): Application[] {
  return inView(apps, f).filter(a => passes(a, f))
}

export interface FacetCounts {
  health: Partial<Record<AppHealth, number>>
  class: Partial<Record<AppClass, number>>
  source: Partial<Record<AppSource, number>>
  env: Record<string, number>
}

/** How many applications in view carry each value of a facet, given what is ticked in the other facets. */
export function facetCounts(apps: Application[], f: AppFilters): FacetCounts {
  const view = inView(apps, f)
  const out: FacetCounts = { health: {}, class: {}, source: {}, env: Object.create(null) }
  for (const a of view) {
    if (passes(a, f, 'health')) out.health[a.health] = (out.health[a.health] ?? 0) + 1
    if (passes(a, f, 'class')) out.class[a.class] = (out.class[a.class] ?? 0) + 1
    if (passes(a, f, 'source')) out.source[a.source] = (out.source[a.source] ?? 0) + 1
    if (passes(a, f, 'env')) for (const e of envsOf(a)) out.env[e] = (out.env[e] ?? 0) + 1
  }
  return out
}

/** The applications counted by the facets: in view, whatever is ticked. */
export function countableApplications(apps: Application[], f: AppFilters): Application[] {
  return inView(apps, f)
}
