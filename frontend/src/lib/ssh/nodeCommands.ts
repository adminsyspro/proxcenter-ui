// Commands the node routes send, built here rather than inside the route
// files: the SSH catalog (lib/ssh/catalog/specs) generates each operation's
// shapes from these very builders, so a route cannot send a command the
// catalog does not know (roadmap#107). Pure: no I/O, no import of the
// executors.

import { APT_DIST_UPGRADE, asRoot } from '@/lib/ssh/sudo'

/** The kernel hwmon read of the inventory header. A sysfs read, no variable part. */
export const HWMON_COMMAND =
  'grep -H . /sys/class/hwmon/hwmon*/name /sys/class/hwmon/hwmon*/temp*_label /sys/class/hwmon/hwmon*/temp*_input 2>/dev/null || true'

/** Whether sshfs is installed on the node. */
export const SSHFS_CHECK_COMMAND = 'which sshfs'

/** Connectivity probes of the connection tests. */
export const HOSTNAME_COMMAND = 'hostname'
export const SHORT_HOSTNAME_COMMAND = 'hostname -s'
export const ECHO_OK_COMMAND = 'echo ok'

/** Release a stuck configuration lock. `vmid` is validated by the caller. */
export function guestUnlockCommand(kind: 'qemu' | 'lxc', vmid: string): string {
  return asRoot(`${kind === 'lxc' ? 'pct' : 'qm'} unlock ${vmid}`)
}

/** Toggle HA maintenance of `node` (validated by the caller). */
export function haMaintenanceCommand(enable: boolean, node: string): string {
  return asRoot(`ha-manager crm-command node-maintenance ${enable ? 'enable' : 'disable'} ${node}`)
}

/**
 * The VM console thumbnail: a QEMU screendump into a scratch file, read back
 * as base64. QEMU writes the file as root, so its reading and removal are
 * privileged too; the EXIT trap removes it on every outcome.
 */
export function screenshotCommand(vmid: string): string {
  const tmpFile = `/tmp/pxc-screen-${vmid}.ppm`

  return `trap '${asRoot(`rm -f ${tmpFile}`)}' EXIT; ${asRoot(`pvesh create /nodes/localhost/qemu/${vmid}/monitor --command 'screendump ${tmpFile}'`)} > /dev/null 2>&1 && ${asRoot(`base64 -w0 ${tmpFile}`)}`
}

/** Reboot the node one second after the SSH session closed. */
export const REBOOT_COMMAND = `nohup bash -c 'sleep 1 && ${asRoot('reboot')}' > /dev/null 2>&1 &`

// Both files live under /var/log: on PVE 9 (Debian 13) /tmp is a tmpfs, so the
// reboot that follows a kernel update used to wipe the only record of what apt
// printed (adminsyspro/proxcenter-ui discussion #928).
export const UPGRADE_STATUS_FILE = '/var/log/proxcenter-upgrade.status'
export const UPGRADE_LOG_FILE = '/var/log/proxcenter-upgrade.log'

// Exits 0 when the node needs a reboot. PVE never creates
// /var/run/reboot-required (no update-notifier-common), so the reliable signal
// is a newer installed kernel than the running one. No single quotes: it is
// embedded in the single-quoted upgrade script.
const REBOOT_REQUIRED_TEST =
  `{ test -f /var/run/reboot-required || { L=$(ls /boot/vmlinuz-* 2>/dev/null | sed "s|^/boot/vmlinuz-||" | sort -V | tail -n 1); [ -n "$L" ] && [ "$L" != "$(uname -r)" ]; }; }`

/**
 * Start the node upgrade in the background.
 *
 * Only a successful apt run may reboot: rebooting after a failure would turn
 * FAILED into REBOOTING, then into COMPLETED once the node is back. A run that
 * reboots writes REBOOTING directly, never COMPLETED first, or a poll in
 * between would make the dialog send its own reboot. If reboot itself fails,
 * the run is still a success that leaves the reboot to the operator. The status
 * and log files live in /var/log: a non-root account writes them through a
 * pinned `sudo -n tee`, the apt run itself as root.
 *
 * RUNNING is written before the background job starts, so the first poll can
 * never read the outcome of a previous run. APT_DIST_UPGRADE keeps locally
 * modified conffiles (confdef/confold) and sets DEBIAN_FRONTEND by env inside
 * the privileged command: sudo drops the exported one, and keeping it through
 * env_keep would let the caller choose a value debconf evaluates as root.
 * pipefail keeps apt's exit code through the tee that appends the log.
 */
export function upgradeStartCommand(autoReboot: boolean): string {
  const setStatus = (s: string) => `echo ${s} | ${asRoot(`tee ${UPGRADE_STATUS_FILE}`)} > /dev/null`
  const successCmd = autoReboot
    ? `if ${REBOOT_REQUIRED_TEST}; then ${setStatus('REBOOTING')}; sleep 2; ${asRoot('reboot')} || ${setStatus('COMPLETED')}; else ${setStatus('COMPLETED')}; fi`
    : setStatus('COMPLETED')

  return `${setStatus('RUNNING')}; ${asRoot(`rm -f ${UPGRADE_LOG_FILE}`)}; nohup bash -c '
set -o pipefail; export DEBIAN_FRONTEND=noninteractive
(${asRoot('apt-get update')} 2>&1 && ${asRoot(APT_DIST_UPGRADE)} 2>&1) 2>&1 | ${asRoot(`tee -a ${UPGRADE_LOG_FILE}`)} > /dev/null
if [ $? -eq 0 ]; then ${successCmd}; else ${setStatus('FAILED')}; fi
' > /dev/null 2>&1 &`
}

/**
 * Poll of the upgrade: status, log, and whether a reboot is needed. REBOOTING
 * is the last thing an auto-reboot run writes; once the node is back (booted
 * after that write), the run is over: report COMPLETED, or the dialog would
 * poll a status that never moves again.
 */
export function upgradeStatusCommand(): string {
  const readStatus = `S=$(cat ${UPGRADE_STATUS_FILE} 2>/dev/null || echo UNKNOWN); if [ "$S" = REBOOTING ] && [ $(( $(date +%s) - $(stat -c %Y ${UPGRADE_STATUS_FILE}) )) -gt $(cut -d. -f1 /proc/uptime) ]; then S=COMPLETED; fi; echo "$S"`

  return `${readStatus}; echo '---SEPARATOR---'; cat ${UPGRADE_LOG_FILE} 2>/dev/null; echo '---SEPARATOR---'; if ${REBOOT_REQUIRED_TEST}; then echo YES; else echo NO; fi`
}
