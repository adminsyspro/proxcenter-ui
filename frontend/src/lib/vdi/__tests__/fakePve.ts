/**
 * A small Proxmox for the template build tests (roadmap#285), behind `pveFetch`:
 * VMs, tasks and storages, with the refusals and the quirks the build meets
 * (a clone that has its whole config from its first disk on, but stays locked
 * until its end, and for ever when its task is killed; a digest that no longer
 * matches; a VM on that does not become a template; a change that waits for the
 * next start, which only `current=1` leaves out). Every call is recorded.
 */
import { PveApplicationError } from '@/lib/proxmox/client'

export type FakeVm = {
  vmid: number; node: string; type: 'qemu' | 'lxc'; pool?: string; status: 'running' | 'stopped'; config: Record<string, any>
  /** What waits for its next start; null takes the line away. */
  pending?: Record<string, string | null>
}
type FakeTask = { type: string; vmid: number; status: 'running' | 'stopped'; exitstatus?: string; starttime: number; end: (exitstatus: string) => void }
/** `qmrestore`: a backup is put back over the VM, which is off then. */
export type ByHand = 'qmstop' | 'qmstart' | 'qmreset' | 'qmshutdown' | 'qmrestore' | 'qmtemplate'
export type FakeCall = { method: string; path: string; params: Record<string, string> }

const GIB = 1024 ** 3

const refuse = (status: number, text: string) => new PveApplicationError(`PVE ${status} /x: ${text}`, status)

/** The account of the token that ProxCenter calls with, and that of a person. */
export const OURS = 'root@pam!root'
export const PERSON = 'root@pam'

/** The end of a task that was killed: it cleaned nothing up. */
export const KILLED = 'unexpected status'

/** As Proxmox prints a card: the model and MAC first, then the options by name. */
const printNet = (value: string) => {
  const [head, ...rest] = value.split(',')
  return [head, ...rest.sort()].join(',')
}

export class FakePve {
  vms = new Map<number, FakeVm>()
  tasks = new Map<string, FakeTask>()
  storages = [
    { storage: 'local-lvm', type: 'lvmthin', content: 'images,rootdir', active: 1, enabled: 1, avail: 500 * GIB, total: 1000 * GIB },
    { storage: 'thick', type: 'lvm', content: 'images', active: 1, enabled: 1, avail: 500 * GIB, total: 1000 * GIB },
    { storage: 'isos', type: 'dir', content: 'iso', active: 1, enabled: 1, avail: 500 * GIB, total: 1000 * GIB },
  ] as Array<Record<string, any> & { storage: string }>
  calls: FakeCall[] = []
  /** Throw from here to make a call fail; `after` once Proxmox did what it was asked, its answer lost. */
  before: (call: FakeCall) => void = () => {}
  after: (call: FakeCall) => void | Promise<void> = () => {}
  /** Task types that do not end by themselves. */
  slow = new Set(['qmclone'])
  /** A clone still at its first disk: only the lock and a temporary note are written. */
  firstDisk = true
  /** Freeing the disks of a stopped clone takes longer than the 5 s its task is given: it is killed, and what it wrote stays. */
  killsClones = false
  now: () => Date = () => new Date()
  /** How far the clock of the nodes is ahead of ProxCenter's, in seconds. */
  skew = 0
  /** Under HA, a shutdown is a request to its manager, which shuts the VM down later, by force if need be, with a task of its own. */
  ha = false
  /** The privileges of our token where an ACL gives them, by path: 1 goes down to what is under it, 0 does not. */
  permissions: Record<string, Record<string, number>> = { '/': { 'Sys.Audit': 1 } }
  private serial = 0
  private revs = new Map<number, number>()

  add(vm: Partial<FakeVm> & { vmid: number }): FakeVm {
    const full: FakeVm = { node: 'pve1', type: 'qemu', status: 'stopped', config: {}, ...vm }
    this.vms.set(vm.vmid, full)
    // Another VM under a VMID has another config file.
    this.revs.set(vm.vmid, (this.revs.get(vm.vmid) ?? -1) + 1)
    return full
  }

  /** The running task of this type, on this VMID (the source's, for a clone). */
  task(type: string): FakeTask {
    const t = [...this.tasks.values()].reverse().find(x => x.type === type && x.status === 'running')
    if (!t) throw new Error(`no ${type} task is running`)
    return t
  }

  writes(vmid?: number): FakeCall[] {
    return this.calls.filter(c => c.method !== 'GET' && (vmid === undefined || new RegExp(`/(qemu|lxc)/${vmid}(/|\\?|$)`).test(c.path)))
  }

  fetch = async (_conn: unknown, path: string, init: { method?: string; body?: string } = {}): Promise<any> => {
    const call: FakeCall = { method: init.method ?? 'GET', path, params: Object.fromEntries(new URLSearchParams(init.body ?? '')) }
    this.calls.push(call)
    this.before(call)
    const answer = this.answer(call)
    await this.after(call)
    return structuredClone(answer)
  }

  private start(type: string, vmid: number, node: string, done: (exitstatus: string) => void, user = OURS): string {
    const starttime = Math.floor(this.now().getTime() / 1000) + this.skew
    const upid = `UPID:${node}:0000${(++this.serial).toString(16)}:0001:${starttime.toString(16).toUpperCase()}:${type}:${vmid}:${user}:`
    const t: FakeTask = {
      type, vmid, status: 'running', starttime,
      end: exitstatus => { t.status = 'stopped'; t.exitstatus = exitstatus; done(exitstatus) },
    }
    this.tasks.set(upid, t)
    if (!this.slow.has(type)) t.end('OK')
    return upid
  }

  /** What an administrator does behind ProxCenter's back: a task, and no recorded call. */
  byHand(type: ByHand, vmid: number, user = PERSON) {
    const vm = this.vms.get(vmid)!
    this.start(type, vmid, vm.node, () => {
      if (type === 'qmtemplate') this.becomesTemplate(vm)
      else if (type === 'qmstart' || type === 'qmreset') this.runs(vm)
      else vm.status = 'stopped'
    }, user)
  }

  /** A CD drive is no disk to it, that of cloud-init included. */
  private becomesTemplate(vm: FakeVm) {
    vm.config.template = 1
    for (const k of Object.keys(vm.config)) if (/^(scsi|sata|efidisk|tpmstate)\d+$/.test(k) && !vm.config[k].includes('media=cdrom')) vm.config[k] = vm.config[k].replace(':vm-', ':base-')
  }

  private runs(vm: FakeVm) {
    vm.config = this.nextConfig(vm)
    delete vm.pending
    vm.status = 'running'
  }

  /** What the VM starts with next time. */
  private nextConfig(vm: FakeVm) {
    return Object.fromEntries(Object.entries({ ...vm.config, ...vm.pending }).filter(([, v]) => v !== null))
  }

  /** The node lost its power, or killed the VM for lack of memory: off, and no task says so. */
  crash(vmid: number) { this.vms.get(vmid)!.status = 'stopped' }

  private rev(vmid: number) { return `digest-${vmid}-${this.revs.get(vmid) ?? 0}` }

  private answer({ method, path, params }: FakeCall): unknown {
    const [url, query = ''] = path.split('?')
    const q = new URLSearchParams(query)
    if (url === '/cluster/resources') {
      return [...this.vms.values()].map(v => ({
        id: `${v.type}/${v.vmid}`, type: v.type, vmid: v.vmid, node: v.node, status: v.status, pool: v.pool,
        name: v.config.name ?? v.config.hostname ?? `VM ${v.vmid}`, template: v.config.template ?? 0,
      }))
    }
    if (url === '/access/permissions') return this.permissionsAt(q.get('path')!)
    if (url === '/cluster/nextid') return String(Array.from({ length: 1000 }, (_, i) => 500 + i).find(i => !this.vms.has(i)))
    const task = /^\/nodes\/([^/]+)\/tasks\/([^/]+)(\/status)?$/.exec(url)
    if (task) {
      const t = this.tasks.get(decodeURIComponent(task[2]))
      if (!t) throw refuse(400, 'no such task')
      if (method === 'DELETE') { if (t.status === 'running') t.end(this.killsClones ? KILLED : 'interrupted by signal'); return null }
      return { status: t.status, exitstatus: t.exitstatus, type: t.type }
    }
    const list = /^\/nodes\/([^/]+)\/tasks$/.exec(url)
    if (list) {
      return [...this.tasks]
        .filter(([upid, t]) => upid.startsWith(`UPID:${list[1]}:`) && String(t.vmid) === q.get('vmid') && t.starttime >= Number(q.get('since') ?? 0) && (q.get('source') !== 'active' || t.status === 'running'))
        .map(([upid, t]) => ({ upid, type: t.type, id: String(t.vmid), starttime: t.starttime, ...(t.status === 'stopped' && { endtime: t.starttime, status: t.exitstatus }) }))
    }
    if (/^\/nodes\/[^/]+\/storage$/.test(url)) return this.storages
    const guest = /^\/nodes\/([^/]+)\/(qemu|lxc)\/(\d+)(\/.*)?$/.exec(url)
    if (!guest) throw refuse(501, `not implemented: ${method} ${url}`)
    const vm = this.vms.get(Number(guest[3]))
    if (!vm || vm.node !== guest[1] || vm.type !== guest[2]) throw refuse(500, `Configuration file 'nodes/${guest[1]}/qemu-server/${guest[3]}.conf' does not exist`)
    return this.onGuest(vm, method, guest[4] ?? '', params, q)
  }

  /** Of one path, as Proxmox works them out: the nearest ACL alone counts, and no entry at all means none. */
  private permissionsAt(path: string) {
    for (let at = path; ; at = at.slice(0, at.lastIndexOf('/')) || '/') {
      const given = this.permissions[at]
      if (given) {
        const held = Object.entries(given).filter(([, propagates]) => at === path || propagates === 1)
        return held.length ? { [path]: Object.fromEntries(held) } : {}
      }
      if (at === '/') return {}
    }
  }

  private onGuest(vm: FakeVm, method: string, sub: string, params: Record<string, string>, query: URLSearchParams): unknown {
    const what = `${method} ${sub}`
    const locked = () => { if (vm.config.lock) throw refuse(500, `VM is locked (${vm.config.lock})`) }
    switch (what) {
      case 'GET /config': return { ...(query.get('current') === '1' ? vm.config : this.nextConfig(vm)), digest: this.rev(vm.vmid) }
      case 'GET /status/current': return { status: vm.status, vmid: vm.vmid, name: vm.config.name ?? `VM ${vm.vmid}` }
      case 'PUT /config': {
        locked()
        const { digest, delete: gone, ...set } = params
        if (digest && digest !== this.rev(vm.vmid)) throw refuse(500, 'detected modified configuration - file changed by other user? Try again.')
        for (const k of gone?.split(',') ?? []) delete vm.config[k]
        for (const [k, v] of Object.entries(set)) vm.config[k] = /^net\d+$/.test(k) ? printNet(v) : v
        this.revs.set(vm.vmid, (this.revs.get(vm.vmid) ?? 0) + 1)
        return null
      }
      case 'POST /clone': return this.clone(vm, params)
      case 'POST /status/start':
        locked()
        if (vm.status === 'running') throw refuse(500, `VM ${vm.vmid} already running`)
        return this.start('qmstart', vm.vmid, vm.node, () => this.runs(vm))
      case 'POST /status/stop':
        return this.start('qmstop', vm.vmid, vm.node, () => { vm.status = 'stopped' })
      case 'POST /status/shutdown':
        locked()
        if (vm.status !== 'running') throw refuse(500, `VM ${vm.vmid} not running`)
        if (this.ha) return this.start('hashutdown', vm.vmid, vm.node, () => {})
        return this.start('qmshutdown', vm.vmid, vm.node, exit => { if (exit === 'OK') vm.status = 'stopped' })
      case 'POST /template':
        locked()
        if (vm.status === 'running') throw refuse(500, "you can't convert a VM to template if VM is running")
        return this.start('qmtemplate', vm.vmid, vm.node, exit => { if (exit === 'OK') this.becomesTemplate(vm) })
      case 'DELETE ':
        locked()
        if (vm.status === 'running') throw refuse(500, `VM ${vm.vmid} is running - destroy failed`)
        if (vm.config.protection) throw refuse(500, "can't remove VM - protection mode enabled")
        return this.start('qmdestroy', vm.vmid, vm.node, () => { this.vms.delete(vm.vmid) })
    }
    throw refuse(501, `not implemented: ${what}`)
  }

  private clone(source: FakeVm, params: Record<string, string>) {
    const newid = Number(params.newid)
    if (this.vms.has(newid)) throw refuse(500, `unable to create VM ${newid}: config file already exists`)
    const { snapshots: _s, parent: _p, ...config } = structuredClone(source.config)
    for (const [k, v] of Object.entries(config)) {
      if (/^net\d+$/.test(k)) config[k] = printNet(String(v).replace(/=([0-9A-F]{2}:){5}[0-9A-F]{2}/, `=BC:24:11:00:00:0${k.slice(3)}`))
      else if (/^(scsi|sata|efidisk|tpmstate)\d+$/.test(k)) config[k] = String(v).replace(/^[^:]+:vm-\d+-/, `${params.storage ?? 'local-lvm'}:vm-${newid}-`)
    }
    const whole = { ...config, name: params.name, ...(params.description && { description: `${params.description}\n` }) }
    const copy = this.add({
      vmid: newid, node: source.node, pool: params.pool,
      // Written again after each disk, with the name and the notes, and still locked.
      config: this.firstDisk ? { ...structuredClone(whole), lock: 'clone' } : { description: 'qmclone temporary file\n', lock: 'clone' },
    })
    return this.start('qmclone', source.vmid, source.node, exit => {
      if (exit === KILLED) return
      if (exit !== 'OK' && !exit.startsWith('WARNINGS')) { this.vms.delete(newid); return }
      copy.config = whole
    })
  }
}
