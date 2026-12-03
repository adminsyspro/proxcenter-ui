// NodeRestriction read from the API server's own options, where it runs as a
// pod (kubeadm, Talos, RKE2). The plugin is not on by default in kube-apiserver:
// it must be in --enable-admission-plugins (or the deprecated --admission-control)
// and not in --disable-admission-plugins.
import type { NodeRestrictionResult } from './inventory'

const PLUGIN = 'NodeRestriction'

/** The values of a repeated list flag, given as `--flag=a,b` or `--flag a,b`. */
function flagValues(words: string[], flag: string): string[] {
  const values: string[] = []
  words.forEach((w, i) => {
    if (w === flag && i + 1 < words.length) values.push(words[i + 1])
    else if (w.startsWith(`${flag}=`)) values.push(w.slice(flag.length + 1))
  })
  return values.flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean)
}

function apiServerWords(pod: any): string[] | null {
  const containers: any[] = pod?.spec?.containers ?? []
  const c = containers.find(x => x?.name === 'kube-apiserver' || String(x?.command?.[0] ?? '').endsWith('kube-apiserver'))
  return c ? [...(c.command ?? []), ...(c.args ?? [])].map(String) : null
}

/** Enabled when every API server pod enables the plugin; null when no pod runs an API server. */
export function nodeRestrictionFromPods(pods: any[]): NodeRestrictionResult | null {
  const servers = pods.map(apiServerWords).filter((w): w is string[] => w !== null)
  if (servers.length === 0) return null
  const enabled = servers.every(words =>
    [...flagValues(words, '--enable-admission-plugins'), ...flagValues(words, '--admission-control')].includes(PLUGIN) &&
    !flagValues(words, '--disable-admission-plugins').includes(PLUGIN))
  return { state: enabled ? 'enabled' : 'disabled', source: 'flags' }
}
