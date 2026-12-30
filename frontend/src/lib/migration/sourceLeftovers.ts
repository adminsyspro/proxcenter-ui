import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { assertNodeName, assertVmid } from '@/lib/ssh/validate'

export type LeftoverGuestType = 'qemu' | 'lxc'

export type LeftoverCleanup = {
  /** The steps that ran to the end: `pool`, `acl`, `firewall`, `backup jobs`. */
  cleaned: string[]
  /** What stayed behind, one English line each, for the log. */
  left: string[]
}

const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' }

function message(e: unknown): string {
  return String((e as { message?: string } | null)?.message || e).replace(/[\r\n]+/g, ' ').trim()
}

function form(params: Record<string, string>): RequestInit {
  return { method: 'PUT', headers: FORM, body: new URLSearchParams(params).toString() }
}

function withoutVmid(list: unknown, vmid: string): { had: boolean; rest: string } {
  const ids = String(list ?? '').split(/[,;\s]+/).filter(Boolean)

  return { had: ids.includes(vmid), rest: ids.filter(id => id !== vmid).join(',') }
}

/** Why the VMID cannot be cleaned now, or null when no guest holds it. */
async function vmidTaken(conn: ProxmoxClientOptions, vmid: string): Promise<string | null> {
  try {
    const guests = await pveFetch<{ vmid?: number | string }[]>(conn, '/cluster/resources?type=vm')
    if (!Array.isArray(guests)) throw new Error('unexpected answer to /cluster/resources')

    return guests.some(g => String(g?.vmid) === vmid) ? 'a guest with this VMID exists again on the source cluster' : null
  } catch (e) {
    return `cannot tell whether the VMID is free again (${message(e)})`
  }
}

/**
 * What a guest leaves on its source cluster once `remote_migrate` with
 * `delete=1` destroyed it, removed through the API.
 *
 * Proxmox destroys the guest and its referenced volumes inside the migration
 * task, but keeps everything else a `DELETE ?purge=1` would remove (lab,
 * PVE 9.2 and 9.3, 2026-12-09): the pool entry, the ACLs on `/vms/<vmid>`,
 * the firewall file and the VMID in backup jobs. A guest created later with
 * that VMID inherits all of them, rights and open ports included. Removing
 * them here keeps the source as a purge would.
 *
 * Nothing is touched when a guest holds the VMID again, or when that cannot be
 * told: the leftovers would then be someone else's configuration. Each step
 * runs on its own, a failure is reported in `left` and the next step goes on.
 * Editing backup jobs needs Sys.Modify on `/`.
 */
export async function cleanSourceLeftovers(
  conn: ProxmoxClientOptions,
  input: { node: string; type: LeftoverGuestType; vmid: string; pool?: string | null },
): Promise<LeftoverCleanup> {
  const vmid = assertVmid(input.vmid)
  const node = assertNodeName(input.node)
  const type = input.type === 'lxc' ? 'lxc' : 'qemu'
  const result: LeftoverCleanup = { cleaned: [], left: [] }

  const taken = await vmidTaken(conn, vmid)
  if (taken) {
    result.left.push(`all: ${taken}`)

    return result
  }

  // The VMID is read again before every step but the first: a guest created
  // with it while the cleanup runs must keep its ACLs and its firewall.
  let fresh = true
  let stopped = false
  const step = async (name: string, run: () => Promise<string[]>) => {
    if (stopped) return
    if (!fresh) {
      const reason = await vmidTaken(conn, vmid)
      if (reason) {
        stopped = true
        result.left.push(`${name} and the next steps: ${reason}`)

        return
      }
    }
    fresh = false
    try {
      const failures = await run()
      if (failures.length === 0) result.cleaned.push(name)
      else result.left.push(...failures)
    } catch (e) {
      result.left.push(`${name}: ${message(e)}`)
    }
  }

  if (input.pool) {
    const pool = input.pool
    await step('pool', async () => {
      try {
        await pveFetch(conn, `/pools/${encodeURIComponent(pool)}`, form({ vms: vmid, delete: '1' }))
      } catch (e) {
        // The entry of a destroyed guest is not listed by GET, so removal is
        // always attempted: "not a pool member" means it was already gone.
        if (!/is not a pool member/.test(message(e))) throw e
      }

      return []
    })
  }

  await step('acl', async () => {
    const acl = await pveFetch<{ path?: string; type?: string; ugid?: string; roleid?: string }[]>(conn, '/access/acl')
    const param: Record<string, string> = { user: 'users', group: 'groups', token: 'tokens' }
    for (const entry of (Array.isArray(acl) ? acl : []).filter(a => a?.path === `/vms/${vmid}`)) {
      const who = param[String(entry.type)]
      if (!who || !entry.ugid || !entry.roleid) continue
      await pveFetch(conn, '/access/acl', form({ path: `/vms/${vmid}`, roles: entry.roleid, delete: '1', [who]: entry.ugid }))
    }

    return []
  })

  await step('firewall', async () => {
    const base = `/nodes/${encodeURIComponent(node)}/${type}/${vmid}/firewall`
    const rules = await pveFetch<{ pos?: number }[]>(conn, `${base}/rules`)
    // Positions shift down on every deletion: the last one first.
    const positions = (Array.isArray(rules) ? rules : []).map(r => Number(r?.pos)).filter(Number.isInteger).sort((a, b) => b - a)
    for (const pos of positions) await pveFetch(conn, `${base}/rules/${pos}`, { method: 'DELETE' })

    const aliases = await pveFetch<{ name?: string }[]>(conn, `${base}/aliases`)
    for (const alias of Array.isArray(aliases) ? aliases : []) {
      if (alias?.name) await pveFetch(conn, `${base}/aliases/${encodeURIComponent(alias.name)}`, { method: 'DELETE' })
    }

    const ipsets = await pveFetch<{ name?: string }[]>(conn, `${base}/ipset`)
    for (const set of Array.isArray(ipsets) ? ipsets : []) {
      // A set that still holds entries is refused without force.
      if (set?.name) await pveFetch(conn, `${base}/ipset/${encodeURIComponent(set.name)}?force=1`, { method: 'DELETE' })
    }

    const options = await pveFetch<Record<string, unknown>>(conn, `${base}/options`)
    const keys = Object.keys(options && typeof options === 'object' ? options : {}).filter(k => k !== 'digest')
    if (keys.length > 0) await pveFetch(conn, `${base}/options`, form({ delete: keys.join(',') }))

    return []
  })

  await step('backup jobs', async () => {
    const jobs = await pveFetch<Record<string, unknown>[]>(conn, '/cluster/backup')
    const failures: string[] = []
    for (const job of Array.isArray(jobs) ? jobs : []) {
      const id = typeof job?.id === 'string' ? job.id : ''
      if (!id || (job.type !== undefined && job.type !== 'vzdump')) continue
      const path = `/cluster/backup/${encodeURIComponent(id)}`
      try {
        // Same rules as the purge of a guest (PVE::VZDump::Plugin): an
        // explicit list loses the VMID and goes when nothing is left; an
        // "all" job loses it from its exclusions.
        if (job.vmid !== undefined) {
          const { had, rest } = withoutVmid(job.vmid, vmid)
          if (!had) continue
          await pveFetch(conn, path, rest ? form({ vmid: rest }) : { method: 'DELETE' })
        } else if (job.exclude !== undefined) {
          const { had, rest } = withoutVmid(job.exclude, vmid)
          if (!had) continue
          await pveFetch(conn, path, form(rest ? { exclude: rest } : { delete: 'exclude' }))
        }
      } catch (e) {
        failures.push(`backup job ${id}: ${message(e)}`)
      }
    }

    return failures
  })

  return result
}
