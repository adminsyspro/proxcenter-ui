// src/lib/k8s/upgrade.ts
// The version rules of a Kubernetes upgrade, the same as the orchestrator's
// (internal/provisioning/upgrade.go): a release of the running distribution,
// newer than the running one, at most one minor version ahead.

/** k3s "v1.37.2+k3s1" and RKE2 "v1.37.2+rke2r1": minor, patch, revision. */
const RELEASE = /^v1\.(\d{1,3})\.(\d{1,3})\+(k3s|rke2r)(\d{1,3})$/
/** kubeadm "1.37.3": minor, patch (the apt packages' version, no leading v). */
const KUBEADM_RELEASE = /^1\.(\d{1,3})\.(\d{1,3})$/

interface Release { minor: number; patch: number; flavour: string; rev: number }

function parse(v: string): Release | null {
  const m = RELEASE.exec(v)
  if (m) return { minor: Number(m[1]), patch: Number(m[2]), flavour: m[3], rev: Number(m[4]) }
  const k = KUBEADM_RELEASE.exec(v)
  return k ? { minor: Number(k[1]), patch: Number(k[2]), flavour: 'kubeadm', rev: 0 } : null
}

function newerThan(a: Release, b: Release): boolean {
  if (a.minor !== b.minor) return a.minor > b.minor
  if (a.patch !== b.patch) return a.patch > b.patch
  return a.rev > b.rev
}

export type UpgradeRefusal = 'unknown_current' | 'format' | 'not_newer' | 'skips_minor'

/** Why target cannot follow current, or null when it can. */
export function upgradeRefusal(current: string, target: string): UpgradeRefusal | null {
  const cur = parse(current)
  if (!cur) return 'unknown_current'
  const next = parse(target)
  if (!next || next.flavour !== cur.flavour) return 'format'
  if (!newerThan(next, cur)) return 'not_newer'
  if (next.minor > cur.minor + 1) return 'skips_minor'
  return null
}

/** The next minor version's line ("v1.38", "1.38" for kubeadm), for the dialog's hint. */
export function nextMinor(current: string): string | null {
  const cur = parse(current)
  if (!cur) return null
  return cur.flavour === 'kubeadm' ? `1.${cur.minor + 1}` : `v1.${cur.minor + 1}`
}

/** The minor version of a release (37 for v1.37.2+k3s1 or 1.37.3). */
export function minorOf(version: string): number | null {
  return parse(version)?.minor ?? null
}

/**
 * The newest Kubernetes minor version a Talos release runs: Talos 1.N supports
 * Kubernetes up to 1.(N+23) (Talos's compatibility tables: 1.13 up to 1.36,
 * 1.14 up to 1.37). talosctl checks it again before upgrading.
 */
export function talosMaxMinor(talosVersion: string): number | null {
  const m = /^v?1\.(\d{1,3})\.\d{1,3}$/.exec(talosVersion)
  return m ? Number(m[1]) + 23 : null
}

function byNewest(a: string, b: string): number {
  return newerThan(parse(a)!, parse(b)!) ? -1 : 1
}

/**
 * The releases current can be upgraded to in one step, newest first: the
 * newer patches of its minor line and every release of the next one.
 */
export function upgradeCandidates(current: string, releases: string[]): string[] {
  return releases.filter(v => upgradeRefusal(current, v) === null).sort(byNewest)
}

/**
 * The steps from current to the newest release when it is more than one minor
 * version ahead: the newest release of each minor line in turn. Empty when the
 * newest release is reachable in one step (or there is none).
 */
export function upgradePath(current: string, releases: string[]): string[] {
  const cur = parse(current)
  if (!cur) return []
  const valid = releases.filter(v => parse(v)?.flavour === cur.flavour)
  const newestOfLine = (minor: number) => valid.filter(v => parse(v)!.minor === minor).sort(byNewest)[0]
  const path: string[] = []
  for (let minor = cur.minor + 1; newestOfLine(minor); minor++) path.push(newestOfLine(minor))
  return path.length > 1 ? path : []
}
