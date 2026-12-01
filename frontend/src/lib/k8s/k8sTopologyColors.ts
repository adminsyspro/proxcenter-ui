/** Per-kind accent color for type label chips in the topology canvas */
export function kindColor(kind: string): string {
  switch (kind) {
    case 'deployment': return '#1976d2'
    case 'statefulset': return '#7b1fa2'
    case 'daemonset': return '#0288d1'
    case 'job': return '#f57c00'
    case 'cronjob': return '#ef6c00'
    case 'replicaset': return '#5c6bc0'
    case 'podGroup': return '#43a047'
    case 'pod': return '#388e3c'
    case 'service': return '#00838f'
    case 'ingress': return '#6d4c41'
    case 'configmap': return '#546e7a'
    case 'secret': return '#8d6e63'
    case 'pvc': return '#00796b'
    case 'pv': return '#00695c'
    case 'hpa': return '#3949ab'
    default: return '#78909c'
  }
}

/** Per-kind remixicon class (mirrors resourceKinds icons; adds topology-only kinds) */
export function kindIcon(kind: string): string {
  switch (kind) {
    case 'deployment': return 'ri-rocket-line'
    case 'statefulset': return 'ri-database-2-line'
    case 'daemonset': return 'ri-loop-left-line'
    case 'job': return 'ri-play-circle-line'
    case 'cronjob': return 'ri-timer-line'
    case 'replicaset': return 'ri-file-copy-line'
    case 'podGroup': return 'ri-stack-line'
    case 'pod': return 'ri-box-3-line'
    case 'service': return 'ri-router-line'
    case 'ingress': return 'ri-global-line'
    case 'configmap': return 'ri-file-list-2-line'
    case 'secret': return 'ri-key-2-line'
    case 'pvc': return 'ri-hard-drive-2-line'
    case 'pv': return 'ri-database-line'
    case 'hpa': return 'ri-expand-width-line'
    default: return 'ri-shapes-line'
  }
}

/** Health color: red for unhealthy, orange for degraded, green for healthy */
export function healthColor(healthy: boolean, reason?: string): string {
  if (!healthy) return '#f44336'
  if (reason) return '#ff9800'
  return '#4caf50'
}

/** Phase badge color (matches healthDotColor conventions from ClusterCard) */
export function phaseColor(phase: string): string {
  switch (phase.toLowerCase()) {
    case 'running':
    case 'active':
    case 'bound':
      return '#4caf50'
    case 'pending':
    case 'unknown':
      return '#ff9800'
    case 'failed':
    case 'terminating':
      return '#f44336'
    case 'succeeded':
    case 'completed':
      return '#9e9e9e'
    default: return '#9e9e9e'
  }
}
