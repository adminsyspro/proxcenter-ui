// The shapes of every EXACT operation, generated from the builders that make
// the commands (roadmap#107). ssh-catalog.json is written from this file by
// catalog.test.ts (UPDATE_SSH_CATALOG=1); the test fails when the two differ,
// so a builder cannot change what it sends without the catalog following.
//
// Read at generation time only: the barrier reads the JSON, never this file,
// so importing the feature modules here creates no cycle at runtime.

import { CEPH_RELEASES, CEPH_REPOSITORIES, installArgv, osdCreateArgv, osdDestroyArgv, type OsdCreateInput } from '@/lib/ceph/pvecephCommands'
import { detachedLogCommand, detachedRunCommand, INSTALL_RUNNING_COMMAND, sudoCheckCommand } from '@/lib/ceph/detachedPveceph'
import { CEPH_GROUP_FLAGS, groupFlagCommand, okToStopCommand } from '@/lib/ceph/nodeNoout'
import { CONFIG_STAMPS_COMMAND } from '@/lib/changes/configStamps'
import { buildSSHAuditCommand } from '@/lib/compliance/ssh-checks'
import { RAPL_COMMAND } from '@/lib/green/rapl'
import { buildSFlowConfigureCommand, SFLOW_PROBE_COMMAND } from '@/lib/sflow/configure'
import { GUEST_MACS_COMMAND } from '@/lib/sflow/guestMacs'
import { IP_LINK_LIST, OVS_LIST_BRIDGES, OVS_SFLOW_SETTINGS, OVS_VERSION, OVS_WHICH_AND_LIST } from '@/lib/sflow/probeCommands'
import {
  guestUnlockCommand, haMaintenanceCommand, HOSTNAME_COMMAND, HWMON_COMMAND, REBOOT_COMMAND, screenshotCommand,
  SHORT_HOSTNAME_COMMAND, SSHFS_CHECK_COMMAND, upgradeStartCommand, upgradeStatusCommand,
} from '@/lib/ssh/nodeCommands'
import { asRoot, buildSudoCheckCommand } from '@/lib/ssh/sudo'
import { buildPingCommand } from '@/lib/vdc/tenantNetworkReachability'
import { siteLatencyCommand } from '@/lib/ceph/siteLatency'
import { MAX_NODES_PER_SITE } from '@/lib/ceph/stretchReadiness'

import type { ExactOp } from './ops'
import { fromSample, literal, SLOTS } from './pattern'

export interface Shape {
  name: string
  pattern: string
  /**
   * The command modifies nothing on the node or the cluster, so it may run on
   * a connection kept outside the licence (roadmap#58). The orchestrator reads
   * this flag to judge read-only commands, and the frontend lets a caller's
   * readOnly claim stand only for a shape that carries it.
   */
  readOnly?: true
}

// Sample values: each one is found nowhere else in the commands it is used in.
const VMID = '987654'
const NODE = 'pxcnodeslot'
const OSD = '424242'
const TAG = 'pxctagslot'
const DEV = '/dev/pxcdevslot'
const DEV2 = '/dev/pxcdbslot'
const DEV3 = '/dev/pxcwalslot'
const GIB = '7171'
const GIB2 = '7272'
const CLS = 'pxcclassslot'

function shape(name: string, pattern: string): Shape {
  return { name, pattern }
}

/** A shape that only reads (see Shape.readOnly). */
function read(name: string, pattern: string): Shape {
  return { name, pattern, readOnly: true }
}

/** Every combination of the options of `pveceph osd create`, in the order the builder writes them. */
function osdCreateInputs(): { name: string; input: OsdCreateInput; samples: Record<string, keyof typeof SLOTS> }[] {
  const out: { name: string; input: OsdCreateInput; samples: Record<string, keyof typeof SLOTS> }[] = []

  for (const db of [0, 1, 2]) for (const wal of [0, 1, 2]) for (const encrypted of [false, true]) for (const cls of [false, true]) {
    const input: OsdCreateInput = { dev: DEV }
    const samples: Record<string, keyof typeof SLOTS> = { [DEV]: 'dev' }

    if (db > 0) { input.dbDev = DEV2; samples[DEV2] = 'dev' }
    if (db > 1) { input.dbSizeGiB = Number(GIB); samples[GIB] = 'gib' }
    if (wal > 0) { input.walDev = DEV3; samples[DEV3] = 'dev' }
    if (wal > 1) { input.walSizeGiB = Number(GIB2); samples[GIB2] = 'gib' }
    if (encrypted) input.encrypted = true
    if (cls) { input.deviceClass = CLS; samples[CLS] = 'cls' }
    out.push({ name: `osd-create-db${db}-wal${wal}${encrypted ? '-enc' : ''}${cls ? '-class' : ''}`, input, samples })
  }

  return out
}

/** The pveceph command lines the ceph-provisioning routes may run, with their samples. */
function pvecephArgvs(): { name: string; argv: string[]; samples: Record<string, keyof typeof SLOTS> }[] {
  const out: { name: string; argv: string[]; samples: Record<string, keyof typeof SLOTS> }[] = []

  for (const v of CEPH_RELEASES) for (const r of CEPH_REPOSITORIES) out.push({ name: `install-${v}-${r}`, argv: installArgv(v, r), samples: {} })
  for (const c of osdCreateInputs()) out.push({ name: c.name, argv: osdCreateArgv(c.input), samples: c.samples })
  for (const cleanup of [false, true]) out.push({ name: `osd-destroy${cleanup ? '-cleanup' : ''}`, argv: osdDestroyArgv(Number(OSD), cleanup), samples: { [OSD]: 'num' } })

  return out
}

function cephProvision(): Shape[] {
  const shapes: Shape[] = [
    read('install-running', literal(INSTALL_RUNNING_COMMAND)),
    read('read-log', fromSample(detachedLogCommand(TAG), { [TAG]: 'tag' })),
  ]

  for (const { name, argv, samples } of pvecephArgvs()) {
    // sudo -n -l lists a right and runs nothing.
    shapes.push(read(`sudo-check-${name}`, fromSample(sudoCheckCommand(argv), samples)))
    for (const answerYes of [false, true]) {
      shapes.push(shape(`run-${name}${answerYes ? '-yes' : ''}`, fromSample(detachedRunCommand(argv, TAG, { answerYes }), { ...samples, [TAG]: 'tag' })))
    }
  }

  return shapes
}

function sflowConfigure(): Shape[] {
  const shapes: Shape[] = []
  const cfg = { samplingRate: 40961, pollingInterval: 3071 }
  const numbers = { '40961': 'num', '3071': 'num', '16343': 'num' } as const

  for (const [tName, target, host] of [['name', 'pxccollectorslot:16343', 'pxccollectorslot'], ['ipv6', '[fd00::4242]:16343', 'fd00::4242']] as const) {
    for (const [aName, agent] of [['', undefined], ['-agent4', '192.0.2.123'], ['-agent6', 'fd00::77']] as const) {
      const command = buildSFlowConfigureCommand({ ...cfg, collectorTarget: target } as never, agent)

      shapes.push(shape(`configure-${tName}${aName}`, fromSample(command, { ...numbers, [host]: 'addr', ...(agent ? { [agent]: 'addr' } : {}) })))
    }
  }

  return shapes
}

function sudoCheck(): Shape {
  // The header and the closing migrations probe are fixed; in between, one
  // line per rule of the loaded sudoers rules, each word single-quoted. The
  // words only reach `sudo -n -l`, which lists a right and runs nothing.
  const empty = buildSudoCheckCommand([]).split('\n')
  const last = empty.pop() as string
  const word = SLOTS.sq

  return shape('sudo-check', `${literal(empty.join('\n'))}(?:\\npxc_[rn](?: ${word})+)*\\n${literal(last)}`)
}

export function exactSpecs(): Record<ExactOp, Shape[]> {
  return {
    'node.sensors': [read('hwmon', literal(HWMON_COMMAND))],
    'node.power': [read('rapl', fromSample(RAPL_COMMAND))],
    'node.tool-check': [read('which-sshfs', literal(SSHFS_CHECK_COMMAND))],
    'node.ha-maintenance': [true, false].map(e => shape(e ? 'enable' : 'disable', fromSample(haMaintenanceCommand(e, NODE), { [NODE]: 'node' }))),
    'node.upgrade': [true, false].map(r => shape(r ? 'auto-reboot' : 'no-reboot', fromSample(upgradeStartCommand(r)))),
    'node.upgrade-status': [read('status', fromSample(upgradeStatusCommand()))],
    'node.reboot': [shape('reboot', fromSample(REBOOT_COMMAND))],
    // Writes the frame to a file of /tmp it removes on exit: nothing of the guest or the cluster changes.
    'guest.screenshot': [read('screendump', fromSample(screenshotCommand(VMID), { [VMID]: 'vmid' }))],
    'guest.unlock': (['qemu', 'lxc'] as const).map(k => shape(k, fromSample(guestUnlockCommand(k, VMID), { [VMID]: 'vmid' }))),
    'guest.macs': [read('guest-macs', fromSample(GUEST_MACS_COMMAND))],
    'ceph.group-flag': CEPH_GROUP_FLAGS.flatMap(f => [true, false].map(e =>
      shape(`${e ? 'set' : 'unset'}-${f}`, fromSample(asRoot(groupFlagCommand(f, NODE, e)), { [NODE]: 'node' })))),
    'ceph.ok-to-stop': [read('ok-to-stop', fromSample(okToStopCommand([Number(OSD)]), { [OSD]: 'osds' }))],
    'ceph.site-latency': [read('ping', fromSample(siteLatencyCommand(['pxcpeerslot']), { "'pxcpeerslot'": { raw: `'${SLOTS.addr}'(?: '${SLOTS.addr}'){0,${MAX_NODES_PER_SITE - 1}}` } }))],
    'ceph.provision': cephProvision(),
    'sflow.probe': [
      read('list-bridges', fromSample(OVS_LIST_BRIDGES)),
      read('which-and-list', fromSample(OVS_WHICH_AND_LIST)),
      read('version', fromSample(OVS_VERSION)),
      read('sflow-settings', fromSample(OVS_SFLOW_SETTINGS)),
      read('links', literal(IP_LINK_LIST)),
      read('collector-count', fromSample(SFLOW_PROBE_COMMAND)),
    ],
    'sflow.configure': sflowConfigure(),
    'connection.test': [shape('hostname', literal(HOSTNAME_COMMAND)), shape('short-hostname', literal(SHORT_HOSTNAME_COMMAND))],
    'connection.sudo-check': [sudoCheck()],
    'compliance.audit': [read('cis-audit', fromSample(buildSSHAuditCommand()))],
    'vdc.reachability': [read('ping', fromSample(buildPingCommand(['pxcpeerslot']), { "'pxcpeerslot'": { raw: `'${SLOTS.addr}'(?: '${SLOTS.addr}')*` } }))],
    'changes.config-stamps': [shape('find-guest-configs', literal(CONFIG_STAMPS_COMMAND))],
  }
}

/** The catalog file the barrier and the orchestrator read. */
export function buildCatalog(): { version: number; ops: Record<string, { shapes: Shape[] }> } {
  const specs = exactSpecs()

  return { version: 1, ops: Object.fromEntries(Object.entries(specs).map(([op, shapes]) => [op, { shapes }])) }
}
