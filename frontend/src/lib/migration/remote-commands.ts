/**
 * Pure builders for the shell commands the migration pipelines run on a Proxmox
 * node, and through it on an ESXi host.
 *
 * Names reported by the source hypervisor (datastore names, disk paths, VM
 * names) and paths derived from request data used to be interpolated into
 * double-quoted command strings. Inside double quotes the remote shell still
 * expands `$(...)`, backticks, `\` and `"`, so an unusual name was executed as
 * shell on the node, and in the nested `ssh host "..."` form a second time on
 * the ESXi host. Every value that is not a constant or a checked integer goes
 * through shellEscape() here, and a nested remote command is escaped once more
 * as a whole so it reaches the far shell as one argument.
 *
 * Kept free of I/O so each builder can be checked with a real shell in tests.
 */
import { shellEscape } from "@/lib/ssh/exec"

const q = shellEscape

/** The decimal process id a `... & echo $!` launch prints, or null for anything else. */
export function parseBackgroundPid(output: string | undefined | null): string | null {
  const s = (output ?? "").trim()
  return /^\d{1,10}$/.test(s) ? s : null
}

function tcpPort(port: number | string): number {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid SSH port: ${JSON.stringify(port)}`)
  return p
}

/** ESXi path of a disk file as vCenter reports it: `/vmfs/volumes/<datastore>/<relative path>`. */
export function vmfsPath(datastoreName: string, relativePath: string): string {
  return `/vmfs/volumes/${datastoreName}/${relativePath}`
}

/**
 * `<ssh prefix> -p <port> user@host '<remote command>'`: the login and the whole
 * remote command are one word each for the node's shell, and the remote command
 * is parsed again by the ESXi shell with its own quoting intact.
 */
export function esxiSshCommand(sshPrefix: string, port: number | string, user: string, host: string, remoteCommand: string): string {
  return `${sshPrefix} -p ${tcpPort(port)} ${q(`${user}@${host}`)} ${q(remoteCommand)}`
}

/**
 * Same, authenticated with sshpass from the environment. The password is read
 * from the command's stdin (executeSSH `stdin: esxiPasswordStdin(password)`):
 * on a command line it would land in the node's sudo log and in ps.
 */
export function sshpassEsxiCommand(sshOpts: string, port: number | string, user: string, host: string, remoteCommand: string): string {
  return `IFS= read -r SSHPASS && export SSHPASS && sshpass -e ssh ${sshOpts} -p ${tcpPort(port)} ${q(`${user}@${host}`)} ${q(remoteCommand)} 2>&1`
}

/** The stdin sshpassEsxiCommand reads its password from. */
export function esxiPasswordStdin(password: string): string {
  return `${password}\n`
}

/** Key-based login probe used right after a temporary key was deployed. */
export function esxiKeyLoginProbeCommand(keyPath: string, sshOpts: string, port: number | string, user: string, host: string): string {
  return `ssh -i ${q(keyPath)} ${sshOpts} -p ${tcpPort(port)} ${q(`${user}@${host}`)} 'echo KEYOK' 2>&1`
}

// ── Commands run on the ESXi host ──

/** vmkfstools thin clone of a (possibly locked) descriptor into a new VMDK. */
export function vmkfstoolsCloneCommand(descriptorPath: string, cloneVmdkPath: string): string {
  return `vmkfstools -i ${q(descriptorPath)} ${q(cloneVmdkPath)} -d thin`
}

export function vmkfstoolsDeleteCommand(vmdkPath: string): string {
  return `vmkfstools -U ${q(vmdkPath)}`
}

/** Size in bytes of a file, 0 when it does not exist yet. */
export function fileSizeCommand(path: string): string {
  return `stat -c %s ${q(path)} 2>/dev/null || echo 0`
}

/** Stream a file to stdout. */
export function ddReadCommand(path: string): string {
  return `dd if=${q(path)} bs=4M`
}

export function readlinkCommand(path: string): string {
  return `readlink -f ${q(path)}`
}

export function listDirCommand(path: string): string {
  return `ls -la ${q(path)}`
}

/**
 * Append a public key to the ESXi user's authorized_keys. ESXi keeps them under
 * /etc/ssh/keys-<user>/ by default; some images use ~/.ssh instead.
 */
export function authorizedKeysDeployCommand(user: string, pubKey: string, location: "etc" | "home"): string {
  if (location === "etc") {
    const dir = `/etc/ssh/keys-${user}`
    return `mkdir -p ${q(dir)} 2>/dev/null; echo ${q(pubKey)} >> ${q(`${dir}/authorized_keys`)}; echo DEPLOYED`
  }
  return `mkdir -p ~/.ssh 2>/dev/null; chmod 700 ~/.ssh; echo ${q(pubKey)} >> ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys; echo DEPLOYED`
}

/**
 * Remove the lines holding `keyMaterial` (a slice of the key's base64 body) from
 * both authorized_keys locations, then print `marker`.
 */
export function authorizedKeysRevokeCommand(user: string, keyMaterial: string, marker = "REVOKED"): string {
  // Basic regular expression specials, with `/` for the sed delimiter.
  const pattern = keyMaterial.replaceAll(/[\\/&.^$*[\]]/g, String.raw`\$&`)
  return `sed -i ${q(`/${pattern}/d`)} ${q(`/etc/ssh/keys-${user}/authorized_keys`)} ~/.ssh/authorized_keys 2>/dev/null; echo ${q(marker)}`
}

// ── Commands run on the Proxmox node ──

export function fileExistsCommand(path: string): string {
  return `test -f ${q(path)} && echo EXISTS || echo MISSING`
}

export interface SshfsMountSpec {
  mountPath: string
  /** Comma-separated sshfs `-o` options, assembled from constants and app-generated paths. */
  options: string
  user: string
  host: string
  remotePath: string
  // A password is never part of the command: with `password_stdin` in the
  // options, sshfs reads it from the stdin executeSSH feeds (`stdin`).
}

/**
 * Mount a datastore, with its symbolic links off: the ESXi host names the
 * files, and a link it serves is resolved by the kernel of the node, among the
 * node's own files. The kernel itself refuses them (`nosymfollow`), so a file
 * that turns into a link later is refused too. An older mount ignores the
 * option without a word: the flag is read back, and without it nothing stays
 * mounted.
 */
export function sshfsMountCommand(spec: SshfsMountSpec): string {
  const m = q(spec.mountPath)

  return `mkdir -p ${m} && sshfs -o ${q(spec.options)} ${q(`${spec.user}@${spec.host}:${spec.remotePath}`)} ${m} 2>&1`
    + ` && { mount -o remount,bind,nosuid,nodev,nosymfollow ${m} 2>&1 && findmnt -n -o VFS-OPTIONS -M ${m} | grep -qw nosymfollow`
    + ` || { fusermount -uz ${m}; echo 'this node cannot mount the datastore without following its symbolic links (mount option nosymfollow)'; false; }; }`
}

export type ImageFormat = "raw" | "vmdk" | "qcow2"

export function qemuImgInfoCommand(path: string, format: ImageFormat): string {
  return `timeout 10 qemu-img info -f ${format} ${q(path)} 2>&1`
}

export function qemuNbdServeCommand(socketPath: string, format: ImageFormat, imagePath: string): string {
  return `qemu-nbd --fork --persistent --socket=${q(socketPath)} --format=${format} --cache=writeback --aio=threads ${q(imagePath)} 2>&1`
}

export interface ConvertScriptSpec {
  inputFormat: ImageFormat
  outputFormat: ImageFormat
  sourcePath: string
  outputPath: string
  /** qemu-img's progress and errors (stderr) land here. */
  progressFile: string
  exitFile: string
}

/** Body of the script a background `qemu-img convert` runs from. */
export function qemuImgConvertScript(spec: ConvertScriptSpec): string {
  return `qemu-img convert -p -f ${spec.inputFormat} -O ${spec.outputFormat} ${q(spec.sourcePath)} ${q(spec.outputPath)} 2>${q(spec.progressFile)}\necho $? > ${q(spec.exitFile)}`
}

export interface DdCopyScriptSpec {
  sourcePath: string
  devicePath: string
  progressFile: string
  exitFile: string
}

/** Body of the script a background raw `dd` copy runs from. */
export function ddCopyScript(spec: DdCopyScriptSpec): string {
  return `dd if=${q(spec.sourcePath)} of=${q(spec.devicePath)} bs=4M status=progress 2>${q(spec.progressFile)}\necho $? > ${q(spec.exitFile)}`
}

/**
 * Write `body` to `scriptPath` through a quoted heredoc (no expansion at write
 * time), ready for `nohup bash <scriptPath>`.
 */
export function writeScriptCommand(scriptPath: string, body: string, delimiter = "PCEOF"): string {
  if (body.split("\n").includes(delimiter)) throw new Error("script body contains the heredoc delimiter")
  // The orchestrator admits `cat > "` by prefix: a plain path keeps that form.
  const target = /^[A-Za-z0-9_./-]+$/.test(scriptPath) ? `"${scriptPath}"` : q(scriptPath)

  return `cat > ${target} << '${delimiter}'\n${body}\n${delimiter}`
}

/** Detach `inner` with nohup and print its pid. `inner` is one argument to bash. */
export function backgroundBashCommand(inner: string): string {
  return `nohup bash -c ${q(inner)} > /dev/null 2>&1 & echo $!`
}

/**
 * Detach `inner` like backgroundBashCommand, in a process group of its own, and
 * print the pid that leads it (roadmap#217). The printed pid used to be only
 * the bash wrapper's: killing it left the program it ran (virt-v2v, with its
 * nbdkit, nbdcopy and appliance) running, attached to init. `exec setsid`
 * keeps that same pid, which is not a group leader in the non-interactive
 * launching shell, so setsid does not fork; stopProcessGroupCommand then
 * reaches every process under it. Keeps the `nohup bash` prefix the
 * orchestrator SSH allowlist accepts.
 */
export function detachedProcessGroupCommand(inner: string): string {
  return backgroundBashCommand(`exec setsid bash -c ${q(inner)}`)
}

/**
 * Stop the process group a detachedProcessGroupCommand launch printed: SIGTERM
 * to the whole group (virt-v2v removes its own temporary files on it), up to
 * `graceSec` for it to end, then SIGKILL. Prints STOPPED or KILLED. POSIX sh:
 * a sudo connection runs it under `sudo sh -c`. Starts with `kill ` for the
 * orchestrator SSH allowlist.
 */
export function stopProcessGroupCommand(pgid: string, graceSec = 15): string {
  // `kill -0` and `kill -1` would signal the caller's own group or every process.
  if (!/^[1-9]\d{0,9}$/.test(pgid) || pgid === "1") throw new Error(`Not a single process group id: ${JSON.stringify(pgid)}`)
  if (!Number.isInteger(graceSec) || graceSec < 1) throw new Error(`Invalid grace period: ${graceSec}`)
  const g = `-${pgid}`
  return `kill -TERM ${g} 2>/dev/null; i=0; while kill -0 ${g} 2>/dev/null && [ $i -lt ${graceSec * 2} ]; do sleep 0.5; i=$((i+1)); done; `
    + `if kill -0 ${g} 2>/dev/null; then kill -KILL ${g} 2>/dev/null; echo KILLED; else echo STOPPED; fi`
}

/**
 * Run the script at `scriptPath` with bash, detached in a process group of its
 * own (detachedProcessGroupCommand), and print the pid that leads it. The cold
 * pipeline's copies (dd, curl, qemu-img, ssh to the ESXi host) run as children
 * of such a script: stopProcessGroupCommand on that pid reaches them all,
 * where `kill <pid>` stopped only the script and left them writing (roadmap#217).
 */
export function detachedScriptCommand(scriptPath: string): string {
  return detachedProcessGroupCommand(`bash ${q(scriptPath)}`)
}

/** File name prefix of the vmkfstools clones a migration job creates on an ESXi datastore. */
export function esxiCloneNamePrefix(jobId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(jobId)) throw new Error(`Invalid job id: ${JSON.stringify(jobId)}`)
  return `.proxcenter-clone-${jobId}-`
}

/**
 * ESXi (busybox) command that kills, with SIGKILL, every world whose command
 * line names one of this job's clones: the vmkfstools writing it and the dd
 * reading it. Stopping the ssh client on the Proxmox node does not stop them:
 * vmkfstools writes to a file, not to the ssh channel, and went on cloning
 * after a cancel (roadmap#217). Matched on the clone name, which carries the
 * job id, never on a pid. `ps -c` prints the world id first; the grep of the
 * command itself is skipped.
 */
export function esxiStopCloneWorkersCommand(jobId: string): string {
  return `for w in $(ps -c | grep -F -- ${q(esxiCloneNamePrefix(jobId))} | grep -v grep | awk '{print $1}'); do kill -9 "$w" 2>/dev/null; done; true`
}

/**
 * Free `volumeId` with `pvesm free`, then check in `pvesm list` that it is
 * gone, for up to `waitSec` seconds. `pvesm free` reports success even when
 * the removal it starts fails: an LVM volume still open by a copy was left in
 * place while the job logged "Freed" (roadmap#217). Prints the free output,
 * then a last line VOLUME_FREED, VOLUME_STILL_PRESENT, or VOLUME_UNVERIFIED
 * when the listing itself failed. POSIX sh, starts with `pvesm free` for the
 * orchestrator SSH allowlist.
 */
export function pvesmFreeVerifiedCommand(volumeId: string, vmid: number, waitSec = 10): string {
  const sep = volumeId.indexOf(":")
  if (sep < 1) throw new Error(`Not a PVE volume id: ${JSON.stringify(volumeId)}`)
  if (!Number.isInteger(vmid) || vmid < 1) throw new Error(`Invalid VMID: ${vmid}`)
  if (!Number.isInteger(waitSec) || waitSec < 0) throw new Error(`Invalid wait: ${waitSec}`)
  const vol = q(volumeId)
  const list = `pvesm list ${q(volumeId.slice(0, sep))} --vmid ${vmid}`
  // has: 0 = still listed, 1 = gone, 2 = the listing failed.
  const has = String.raw`has() { l=$(${list} 2>/dev/null) || return 2; printf '%s\n' "$l" | awk '{print $1}' | grep -qxF -- ${vol}; }`
  return `pvesm free ${vol} 2>&1; ${has}; i=0; while has && [ $i -lt ${waitSec} ]; do sleep 1; i=$((i+1)); done; `
    + `has; r=$?; if [ $r -eq 0 ]; then echo VOLUME_STILL_PRESENT; elif [ $r -eq 1 ]; then echo VOLUME_FREED; else echo VOLUME_UNVERIFIED; fi`
}

/**
 * A value for a QEMU option string (`-drive file=...,format=...`): QEMU reads
 * `,,` as one literal comma, so a comma in a path cannot start another option.
 */
export function qemuOptionValue(value: string): string {
  return value.replaceAll(",", ",,")
}

/**
 * One word of a VM's `args:` line. Proxmox splits that line with Perl's
 * Text::ParseWords::shellwords (PVE::Tools::split_args), so a word holding a
 * path from the source inventory ("s117a O'Brien/...") is quoted to stay one
 * QEMU argument. Double quotes, where shellwords drops the backslash before
 * any character: single quotes cannot hold a quote there. A control character
 * is refused: a line break would start another line of the VM config.
 */
export function pveArgsWord(word: string): string {
  if (/[\u0000-\u001f\u007f]/.test(word)) throw new Error("A QEMU argument cannot contain a control character")
  if (/^[\w.,:=/@+%-]+$/.test(word)) return word

  const escaped = word.replace(/[\\"]/g, String.raw`\$&`)

  return '"' + escaped + '"'
}

/**
 * Removes a job's scratch directory and its parent once both are empty.
 * rmdir leaves a directory that still holds anything, so a file the job did
 * not create, or another job's directory, stays.
 */
export function removeEmptyJobDirCommand(dir: string): string {
  return `rmdir ${q(dir)} ${q(dir.slice(0, dir.lastIndexOf("/")))} 2>/dev/null; true`
}

/** Appends the `args:` line made of these QEMU arguments to a VM config file. */
export function appendArgsLineCommand(confPath: string, words: readonly string[]): string {
  const line = "args: " + words.map(pveArgsWord).join(" ")

  return String.raw`printf '%s\n' ` + `${q(line)} >> ${q(confPath)}`
}

/**
 * A double-quoted value for a curl config file (`url = "..."`). curl unescapes
 * `\\` and `\"` inside the quotes; a line break or NUL would start another
 * directive, so they are refused rather than escaped.
 */
export function curlConfigQuoted(value: string): string {
  if (/[\0-\x1f\x7f]/.test(value)) throw new Error("curl config value contains a control character")
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}
