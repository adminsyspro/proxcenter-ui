import { memoryToMiB } from './namespaces/spec'

/** A memory quantity as people read it: 512 MB, 8 GB, 1.5 GB. */
function bytesText(v: string): string {
  if (v === '0') return '0'
  const mib = memoryToMiB(v)
  if (mib === null) return v
  if (mib < 1024) return `${mib} MB`
  const gib = mib / 1024
  return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GB`
}

/** A CPU quantity in cores: 100m is 0.1, 4 is 4. */
function cpuText(v: string): string {
  if (!v.endsWith('m')) return v
  const cores = Number(v.slice(0, -1)) / 1000
  return Number.isFinite(cores) ? String(Number(cores.toFixed(2))) : v
}

/** What a quota resource counts: CPU, memory or storage quantities, or a plain count. */
export function quotaMeasure(resource: string): 'cpu' | 'memory' | 'storage' | 'count' {
  if (/(^|\.)cpu$/.test(resource)) return 'cpu'
  if (/(^|\.)memory$/.test(resource)) return 'memory'
  if (/(^|\.)storage$/.test(resource) || resource.startsWith('requests.ephemeral-storage')) return 'storage'
  return 'count'
}

/** A quota quantity in units people read: cores, MB / GB, or the count as it is. */
export function quotaQuantityText(resource: string, value: string): string {
  const m = quotaMeasure(resource)
  return m === 'cpu' ? cpuText(value) : m === 'memory' || m === 'storage' ? bytesText(value) : value
}

/** "used / hard" of a quota column of the namespaces table, from its "used/hard" in Kubernetes units. */
export function quotaUseText(column: string, raw: string | undefined): string {
  const m = raw ? /^([^/]*)\/(.+)$/.exec(raw) : null
  if (!m) return ''
  const text = column === 'quotaCpu' ? cpuText : column === 'quotaMemory' ? bytesText : (x: string) => x
  return `${text(m[1])} / ${text(m[2])}`
}
