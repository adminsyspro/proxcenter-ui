import { NextResponse } from 'next/server'

import { isNoCephMonError, onCephNode } from '@/lib/ceph/cephNode'
import { onlineCephNodes } from '@/lib/ceph/provisionRoute'
import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'

/*
   Does the cluster already run Ceph? The deploy wizard asks it before it starts, but the routes that install the
   packages and initialize Ceph may be called without it, or long after: they ask again. `pveceph init` keeps the
   fsid of an existing ceph.conf but replaces its public and cluster networks, and `pveceph install` would bring the
   packages of another release.
*/

/** A monitor in ceph.conf: its own section, or the list of their addresses. */
const MONITOR = /^[ \t]*(?:\[mon\.|mon[ _]host[ \t]*=[ \t]*\S)/m

/**
 * True when Ceph is deployed on the cluster, `node` asked first. A ceph.conf without any monitor is a setup that
 * stopped halfway, which the wizard may run again. What cannot be read throws: nothing is written on a doubt.
 */
export async function isCephDeployed(conn: ProxmoxClientOptions, node: string): Promise<boolean> {
  const order = [...new Set([node, ...(await onlineCephNodes(conn))])]
  const read = <T>(path: string) => onCephNode(order, n => pveFetch<T>(conn, `/nodes/${encodeURIComponent(n)}/ceph/${path}`)).then(r => r.value)

  try {
    await read('status')

    return true
  } catch (e) {
    // ceph.conf is shared by the whole cluster: one node with the packages is enough to tell.
    if (isNoCephMonError(e)) return false

    return MONITOR.test(String(await read<string>('cfg/raw')))
  }
}

export const CEPH_DEPLOYED = () => NextResponse.json({ error: 'Ceph is already deployed on this cluster: nothing was changed', code: 'CEPH_DEPLOYED' }, { status: 409 })
