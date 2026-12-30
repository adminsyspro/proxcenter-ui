import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { detachedLogCommand, detachedRunCommand, INSTALL_RUNNING_COMMAND, sudoCheckCommand } from '@/lib/ceph/detachedPveceph'
import { groupFlagCommand, okToStopCommand } from '@/lib/ceph/nodeNoout'
import { installArgv, osdCreateArgv, osdDestroyArgv } from '@/lib/ceph/pvecephCommands'
import { CONFIG_STAMPS_COMMAND } from '@/lib/changes/configStamps'
import { buildSSHAuditCommand } from '@/lib/compliance/ssh-checks'
import { RAPL_COMMAND } from '@/lib/green/rapl'
import { buildSFlowConfigureCommand, SFLOW_PROBE_COMMAND } from '@/lib/sflow/configure'
import { GUEST_MACS_COMMAND } from '@/lib/sflow/guestMacs'
import { IP_LINK_LIST, OVS_LIST_BRIDGES, OVS_SFLOW_SETTINGS, OVS_VERSION, OVS_WHICH_AND_LIST } from '@/lib/sflow/probeCommands'
import { judgeNodeCommand } from '@/lib/ssh/barrier'
import { guestUnlockCommand, haMaintenanceCommand, HOSTNAME_COMMAND, HWMON_COMMAND, REBOOT_COMMAND, screenshotCommand, SSHFS_CHECK_COMMAND, upgradeStartCommand, upgradeStatusCommand } from '@/lib/ssh/nodeCommands'
import { asRoot, buildSudoCheckCommand, FRONTEND_SUDO_RULES, resolveSudo } from '@/lib/ssh/sudo'
import { buildPingCommand } from '@/lib/vdc/tenantNetworkReachability'
import { siteLatencyCommand } from '@/lib/ceph/siteLatency'

import { EXACT_OPS, type SshOp } from './ops'
import { buildCatalog } from './specs'

// When this test fails, a builder changed what it sends: regenerate with
//   UPDATE_SSH_CATALOG=1 npx vitest run src/lib/ssh/catalog/catalog.test.ts
// then copy ssh-catalog.json over the orchestrator's
// internal/sshcatalog/catalog.json, which replays the same file.
const FILE = join(__dirname, 'ssh-catalog.json')
// What the orchestrator replays against its copy (internal/sshcatalog/testdata):
// the same verdicts in Go as here, for the root and the sudo form of each line.
const CORPUS = join(__dirname, 'ssh-catalog-corpus.json')

describe('ssh-catalog.json', () => {
  const built = buildCatalog()

  it('is what the specs generate', () => {
    const text = `${JSON.stringify(built, null, 1)}\n`

    if (process.env.UPDATE_SSH_CATALOG === '1') writeFileSync(FILE, text)
    expect(readFileSync(FILE, 'utf8')).toBe(text)
  })

  it('covers every exact operation and nothing else', () => {
    expect(Object.keys(built.ops).sort()).toEqual([...EXACT_OPS].sort())
  })

  it('only uses what Go (RE2) reads like JavaScript', () => {
    for (const [op, spec] of Object.entries(built.ops)) {
      for (const s of spec.shapes) {
        // A backslash that escapes something, i.e. preceded by an even run of
        // backslashes: lookaround, backreference and the classes RE2 reads
        // differently are refused.
        expect(s.pattern, `${op}/${s.name}`).not.toMatch(/\(\?[=!<]|(?:^|[^\\])(?:\\\\)*\\[1-9bBdDsSwW]/)
        expect(() => new RegExp(`^(?:${s.pattern})$`), `${op}/${s.name}`).not.toThrow()
      }
    }
  })

  it('names every shape once per operation', () => {
    for (const [op, spec] of Object.entries(built.ops)) {
      const names = spec.shapes.map(s => s.name)

      expect(new Set(names).size, op).toBe(names.length)
    }
  })
})

/** The verdict for `line` sent under `op`, as root and as a restricted account. */
function passes(op: SshOp, line: string): boolean {
  const asRootAccount = judgeNodeCommand(op, line, resolveSudo(line, false)).ok
  const asSudoAccount = judgeNodeCommand(op, line, resolveSudo(line, true)).ok

  expect(asSudoAccount, `${op}: the sudo form of ${JSON.stringify(line)}`).toBe(asRootAccount)

  return asRootAccount
}

const ACCEPTED: [SshOp, string][] = [
  ['node.power', RAPL_COMMAND],
  ['guest.unlock', guestUnlockCommand('qemu', '100')],
  ['guest.unlock', guestUnlockCommand('lxc', '999999999')],
  ['guest.screenshot', screenshotCommand('4321')],
  ['node.ha-maintenance', haMaintenanceCommand(true, 'pve1-dr')],
  ['node.ha-maintenance', haMaintenanceCommand(false, 'node.example.com')],
  ['node.upgrade', upgradeStartCommand(true)],
  ['node.upgrade', upgradeStartCommand(false)],
  ['node.upgrade-status', upgradeStatusCommand()],
  ['node.reboot', REBOOT_COMMAND],
  ['ceph.group-flag', asRoot(groupFlagCommand('noout', 'pve2', true))],
  ['ceph.group-flag', asRoot(groupFlagCommand('noup', 'pve-3.lab', false))],
  ['ceph.ok-to-stop', okToStopCommand([0])],
  ['ceph.ok-to-stop', okToStopCommand([3, 14, 159])],
  ['ceph.site-latency', siteLatencyCommand(['10.0.0.1'])],
  ['ceph.site-latency', siteLatencyCommand(['10.0.0.1', 'fd00::1', '10.0.0.3'])],
  ['ceph.provision', sudoCheckCommand(installArgv('tentacle', 'no-subscription'))],
  ['ceph.provision', sudoCheckCommand(osdCreateArgv({ dev: '/dev/sdb' }))],
  ['ceph.provision', detachedRunCommand(installArgv('squid', 'enterprise'), 'ceph-install', { answerYes: true })],
  ['ceph.provision', detachedRunCommand(osdCreateArgv({ dev: '/dev/disk/by-id/nvme-X_1', dbDev: '/dev/nvme0n1', dbSizeGiB: 30, encrypted: true, deviceClass: 'ssd' }), 'osd-create-1', {})],
  ['ceph.provision', detachedRunCommand(osdDestroyArgv(12, true), 'osd-destroy-12', {})],
  ['ceph.provision', INSTALL_RUNNING_COMMAND],
  ['ceph.provision', detachedLogCommand('osd-create-1')],
  ['sflow.configure', buildSFlowConfigureCommand({ collectorTarget: '10.42.0.5:6343', samplingRate: 512, pollingInterval: 30 } as never, '10.42.0.111')],
  ['sflow.configure', buildSFlowConfigureCommand({ collectorTarget: '[2001:db8::5]:6343', samplingRate: 64, pollingInterval: 20 } as never)],
  ['sflow.configure', buildSFlowConfigureCommand({ collectorTarget: 'collector.lab:6343', samplingRate: 64, pollingInterval: 20 } as never, '2001:db8::9')],
  ['connection.sudo-check', buildSudoCheckCommand(FRONTEND_SUDO_RULES)],
  ['connection.sudo-check', buildSudoCheckCommand([])],
  ['compliance.audit', buildSSHAuditCommand()],
  ['vdc.reachability', buildPingCommand(['10.0.0.1'])],
  ['vdc.reachability', buildPingCommand(['10.0.0.1', 'fd00::1', 'host-b.lab'])],
  ['changes.config-stamps', CONFIG_STAMPS_COMMAND],
]

describe('exact operations accept what their builders send', () => {
  it.each(ACCEPTED)('%s %#', (op, line) => {
    expect(passes(op, line)).toBe(true)
  })
})

const REFUSED: [SshOp, string][] = [
  // A tail chained after a valid command.
  ['guest.unlock', `${guestUnlockCommand('qemu', '100')}; reboot`],
  ['guest.unlock', `${guestUnlockCommand('qemu', '100')} && id`],
  ['guest.unlock', guestUnlockCommand('qemu', '100 $(id)')],
  ['guest.unlock', guestUnlockCommand('qemu', '0100')],
  ['node.ha-maintenance', haMaintenanceCommand(true, 'pve1;id')],
  ['node.ha-maintenance', haMaintenanceCommand(true, '-x')],
  ['ceph.group-flag', asRoot('ceph osd set-group noout pve1; rm -rf /')],
  ['ceph.group-flag', asRoot('ceph osd pool delete rbd')],
  ['ceph.ok-to-stop', okToStopCommand([1]).replace('1 -f', '1;id -f')],
  ['ceph.site-latency', siteLatencyCommand(["10.0.0.1'; id; '"])],
  ['ceph.site-latency', siteLatencyCommand(['10.0.0.1']).replace('-c 10', '-c 100000')],
  ['ceph.site-latency', siteLatencyCommand(['-f'])],
  ['ceph.site-latency', siteLatencyCommand(['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4'])],
  ['guest.screenshot', screenshotCommand("1' ; id ; '")],
  ['ceph.provision', sudoCheckCommand(['/usr/bin/pveceph', 'purge'])],
  ['ceph.provision', detachedRunCommand(['/usr/bin/pveceph', 'osd', 'create', '/dev/../etc/passwd'], 'x', {})],
  ['ceph.provision', detachedRunCommand(['/bin/sh', '-c', 'id'], 'x', {})],
  ['ceph.provision', detachedLogCommand('../../etc')],
  ['sflow.configure', buildSFlowConfigureCommand({ collectorTarget: '10.0.0.1:6343', samplingRate: 64, pollingInterval: 20 } as never).replace('header=128', 'header=128 ; id')],
  ['connection.sudo-check', `${buildSudoCheckCommand([])}\nid`],
  ['connection.sudo-check', buildSudoCheckCommand([]).replace('\npxc_r', "\npxc_r 'a' ; id ; \npxc_r")],
  ['vdc.reachability', buildPingCommand(["10.0.0.1'; id; '"])],
  ['node.sensors', 'cat /etc/shadow'],
  ['node.power', `${RAPL_COMMAND}; id`],
  ['node.power', RAPL_COMMAND.replaceAll('/proc/uptime', '/etc/shadow')],
  ['node.power', RAPL_COMMAND.replace('intel-rapl:*', 'intel-rapl:*/../../../../etc')],
  ['connection.test', 'hostname; id'],
  ['changes.config-stamps', `${CONFIG_STAMPS_COMMAND}; id`],
  ['changes.config-stamps', CONFIG_STAMPS_COMMAND.replace('/etc/pve/nodes', '/etc/pve/priv')],
  ['changes.config-stamps', CONFIG_STAMPS_COMMAND.replace("-printf '%T@ %s %p\\n'", '-delete')],
  // An operation's command under another operation's name.
  ['connection.test', guestUnlockCommand('qemu', '100')],
  ['guest.unlock', REBOOT_COMMAND],
]

describe('exact operations refuse anything else', () => {
  it.each(REFUSED)('%s %#', (op, line) => {
    expect(passes(op, line)).toBe(false)
  })
})

// Every command a caller sends with readOnly: true, and commands that must
// never pass for reads on a connection outside the licence (roadmap#58).
const READ_ONLY: [SshOp, string, boolean][] = [
  ['node.sensors', HWMON_COMMAND, true],
  ['node.power', RAPL_COMMAND, true],
  ['node.tool-check', SSHFS_CHECK_COMMAND, true],
  ['node.upgrade-status', upgradeStatusCommand(), true],
  ['guest.screenshot', screenshotCommand('101'), true],
  ['guest.macs', GUEST_MACS_COMMAND, true],
  ['ceph.ok-to-stop', okToStopCommand([1, 2]), true],
  ['ceph.site-latency', siteLatencyCommand(['10.0.0.1']), true],
  ['ceph.provision', sudoCheckCommand(installArgv('tentacle', 'no-subscription')), true],
  ['ceph.provision', INSTALL_RUNNING_COMMAND, true],
  ['ceph.provision', detachedLogCommand('osd-create-1'), true],
  ['compliance.audit', buildSSHAuditCommand(), true],
  ['vdc.reachability', buildPingCommand(['10.0.0.1']), true],
  ['sflow.probe', OVS_LIST_BRIDGES, true],
  ['sflow.probe', OVS_WHICH_AND_LIST, true],
  ['sflow.probe', OVS_VERSION, true],
  ['sflow.probe', OVS_SFLOW_SETTINGS, true],
  ['sflow.probe', IP_LINK_LIST, true],
  ['sflow.probe', SFLOW_PROBE_COMMAND, true],
  ['ceph.provision', detachedRunCommand(osdCreateArgv({ dev: '/dev/sdb' }), 'osd-create-1', {}), false],
  ['ceph.group-flag', asRoot(groupFlagCommand('noout', 'pve2', true)), false],
  ['guest.unlock', guestUnlockCommand('qemu', '100'), false],
  ['node.upgrade', upgradeStartCommand(false), false],
  ['node.reboot', REBOOT_COMMAND, false],
  ['node.ha-maintenance', haMaintenanceCommand(true, 'pve1'), false],
  ['connection.test', HOSTNAME_COMMAND, false],
]

describe('read-only shapes', () => {
  it.each(READ_ONLY)('%s %# reads only: %s', (op, line, readOnly) => {
    for (const sudo of [false, true]) {
      const verdict = judgeNodeCommand(op, line, resolveSudo(line, sudo))

      expect(verdict.ok && verdict.kind === 'exact' && verdict.readOnly, `${op} sudo=${sudo}`).toBe(readOnly)
    }
  })
})

describe('commands without a known operation', () => {
  it('refuses a command sent without its operation', () => {
    expect(judgeNodeCommand(undefined, 'hostname')).toMatchObject({ ok: false, reason: 'no-operation' })
  })

  it('refuses an operation the catalog does not know', () => {
    expect(judgeNodeCommand('nope', 'hostname')).toMatchObject({ ok: false, reason: 'unknown-operation' })
  })

  it('lets a transitional migration command through, as before the catalog', () => {
    expect(judgeNodeCommand('migration.vmware', 'echo ok')).toMatchObject({ ok: true, kind: 'transitional' })
  })
})

describe('ssh-catalog-corpus.json', () => {
  it('holds every verdict above, in both forms, for the orchestrator to replay', () => {
    const entries = [...ACCEPTED.map(([op, line]) => ({ op, line, ok: true })), ...REFUSED.map(([op, line]) => ({ op, line, ok: false }))]
      .flatMap(e => [false, true].map(sudo => {
        const command = resolveSudo(e.line, sudo)
        const verdict = judgeNodeCommand(e.op, e.line, command)

        // The orchestrator replays readOnly too: it judges license-excluded connections by it.
        return e.ok ? { op: e.op, command, ok: true, readOnly: verdict.ok && verdict.kind === 'exact' && verdict.readOnly } : { op: e.op, command, ok: false }
      }))
    const text = `${JSON.stringify(entries, null, 1)}\n`

    if (process.env.UPDATE_SSH_CATALOG === '1') writeFileSync(CORPUS, text)
    expect(readFileSync(CORPUS, 'utf8')).toBe(text)
  })
})
