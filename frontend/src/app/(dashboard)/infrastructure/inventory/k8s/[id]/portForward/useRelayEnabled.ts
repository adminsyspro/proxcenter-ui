import { useEffect, useState } from 'react'

/**
 * Whether the cluster offers kubectl through ProxCenter's relay, as the
 * caller's relay access says it; null while it is read or when it could not
 * be. Read again whenever `reloadKey` changes (the kubectl access dialog,
 * where an administrator turns the relay on and off, was closed).
 */
export function useRelayEnabled(clusterId: string, reloadKey: unknown): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false

    fetch(`/api/v1/k8s/clusters/${clusterId}/relay`, { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((d: { enabled?: unknown }) => { if (!cancelled) setEnabled(d.enabled === true) })
      .catch(() => { if (!cancelled) setEnabled(null) })

    return () => { cancelled = true }
  }, [clusterId, reloadKey])

  return enabled
}
