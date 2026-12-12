// src/lib/k8s/server/releaseTags.ts
// Every release of k3s and RKE2, read from the tags of their official Git
// repositories (the git refs advertisement: no GitHub API quota), and of
// kubeadm, read from the package index of the official apt repository of each
// minor version (pkgs.k8s.io). One read per source per hour at most; null when
// unreachable (offline installation), in which case the version is typed by
// hand.

const REPOSITORIES: Record<string, string> = {
  k3s: 'https://github.com/k3s-io/k3s.git/info/refs?service=git-upload-pack',
  rke2r: 'https://github.com/rancher/rke2.git/info/refs?service=git-upload-pack',
}

/** A release tag ("v1.37.2+k3s1"), not a release candidate nor a peeled ref. */
const RELEASE_TAG = /refs\/tags\/(v1\.\d{1,3}\.\d{1,3}\+(?:k3s|rke2r)\d{1,3})\n/g

/** The kubeadm package's versions in an apt package index ("1.37.3" of 1.37.3-1.1). */
const KUBEADM_PACKAGE = /^Package: kubeadm\nVersion: (1\.\d{1,3}\.\d{1,3})-/gm

/** How many minor versions past the running one are looked for. */
const KUBEADM_MINORS_AHEAD = 4

const TTL_MS = 60 * 60 * 1000
const TIMEOUT_MS = 10_000

const cache = new Map<string, { at: number; releases: string[] }>()

/** "k3s", "rke2r" or "kubeadm", from a running version such as v1.36.6+k3s1 or 1.36.5. */
export function flavourOf(version: string): string | null {
  const m = /\+(k3s|rke2r)\d+$/.exec(version)
  if (m) return m[1]
  return /^1\.\d{1,3}\.\d{1,3}$/.test(version) ? 'kubeadm' : null
}

/** The release names found in a git refs advertisement. */
export function parseReleaseTags(advertisement: string): string[] {
  return [...new Set([...advertisement.matchAll(RELEASE_TAG)].map(m => m[1]))]
}

/** The kubeadm releases listed in an apt package index. */
export function parseKubeadmPackages(index: string): string[] {
  return [...new Set([...index.matchAll(KUBEADM_PACKAGE)].map(m => m[1]))]
}

/** The text at url (cached for an hour), or null when it cannot be read. */
async function readCached(url: string, parse: (text: string) => string[]): Promise<string[] | null> {
  const hit = cache.get(url)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.releases
  try {
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok) return null
    const releases = parse(await res.text())
    cache.set(url, { at: Date.now(), releases })
    return releases
  } catch {
    return null
  }
}

/**
 * The kubeadm releases from the running minor version on: one apt repository
 * per minor, read in turn until one is not published yet.
 */
async function kubeadmReleases(fromMinor: number): Promise<string[] | null> {
  const releases: string[] = []
  for (let minor = fromMinor; minor <= fromMinor + KUBEADM_MINORS_AHEAD; minor++) {
    const found = await readCached(`https://pkgs.k8s.io/core:/stable:/v1.${minor}/deb/Packages`, parseKubeadmPackages)
    if (!found) {
      // The running minor's repository unreadable means offline.
      if (minor === fromMinor) return null
      break
    }
    releases.push(...found)
  }
  return releases
}

/**
 * Every release of the distribution, or null when its source cannot be read.
 * kubeadm needs the running minor version (fromMinor), from which its
 * repositories are read.
 */
export async function releasesOf(flavour: string, fromMinor?: number): Promise<string[] | null> {
  if (flavour === 'kubeadm') return fromMinor === undefined ? null : kubeadmReleases(fromMinor)
  const url = REPOSITORIES[flavour]
  return url ? readCached(url, parseReleaseTags) : null
}

/** Test hook: forget the cached releases. */
export function clearReleaseCache(): void {
  cache.clear()
}
