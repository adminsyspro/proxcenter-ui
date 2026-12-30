'use client'
import { useEffect, useMemo, useState } from 'react'
import type { ResourceListItem } from '@/lib/k8s/types'
import { podIsRunning, type PodShells } from './podAccessUi'
import { byCodeUnit } from '@/lib/codeUnitOrder'

const MAX_PODS = 500

/**
 * The shells of the containers of the running pods shown, asked once per set
 * of pods: the terminal and the files are greyed where no container can open
 * them. Nothing is asked without the right to open a pod.
 */
export function usePodShells(clusterId: string, enabled: boolean, items: ResourceListItem[]): PodShells {
  const [shells, setShells] = useState<PodShells>({})
  const pods = useMemo(() => items
    .filter(i => i.namespace && podIsRunning(i))
    .slice(0, MAX_PODS)
    .map(i => ({ namespace: i.namespace as string, pod: i.name })), [items])
  const key = useMemo(() => pods.map(p => `${p.namespace}/${p.pod}`).sort(byCodeUnit).join(','), [pods])

  useEffect(() => {
    if (!enabled || !key) return
    const ac = new AbortController()
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/shells`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pods }), signal: ac.signal,
    })
      .then(r => (r.ok ? r.json() : null))
      .then(body => { if (body?.shells) setShells(prev => ({ ...prev, ...body.shells })) })
      .catch(() => { /* the buttons stay open: the dialogs say why when they cannot */ })
    return () => ac.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `pods`
  }, [clusterId, enabled, key])

  return shells
}
