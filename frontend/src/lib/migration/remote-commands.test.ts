import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { shellEscape } from "@/lib/ssh/exec"
import {
  authorizedKeysDeployCommand, authorizedKeysRevokeCommand, backgroundBashCommand, curlConfigQuoted, ddCopyScript,
  ddReadCommand, detachedProcessGroupCommand, stopProcessGroupCommand, esxiKeyLoginProbeCommand, esxiSshCommand, fileExistsCommand, fileSizeCommand, listDirCommand,
  parseBackgroundPid, qemuImgConvertScript, qemuImgInfoCommand, qemuNbdServeCommand,
  qemuOptionValue, readlinkCommand, sshfsMountCommand, sshpassEsxiCommand, esxiPasswordStdin, vmfsPath, vmkfstoolsCloneCommand,
  vmkfstoolsDeleteCommand, writeScriptCommand, detachedScriptCommand, esxiCloneNamePrefix, esxiStopCloneWorkersCommand,
  pvesmFreeVerifiedCommand, appendArgsLineCommand, pveArgsWord, removeEmptyJobDirCommand,
} from "./remote-commands"

/**
 * Every builder is checked against a real shell: the command runs in bash (or
 * in sh, for what the ESXi busybox shell will parse) with the program replaced
 * by a function that records its argv, so the test sees exactly what the real
 * program would have received. A canary file inside the hostile name proves
 * that `$(...)` and backticks were never expanded.
 */
const SEP = "\u001f"
// NODE_ENV only because this repo's ProcessEnv augmentation requires it.
const ENV: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: "", NODE_ENV: "test" }

let dir: string
let canary: string
let hostileDs: string
let hostileRel: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "remote-commands-"))
  canary = join(dir, "pwned")
  ENV.HOME = dir
  hostileDs = `ds $(touch ${canary}) \`touch ${canary}\` "dq" 'sq' ;&|<> \\ name`
  hostileRel = `vm 'a'/disk$(touch ${canary})"b".vmdk`
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/**
 * Run `command` with `programs` stubbed by argv-recording functions; return the
 * recorded argv lists in call order. `wrappers` (timeout, nohup) are replaced
 * by functions that drop their own name and run the rest.
 */
function argvOf(programs: string[], command: string, shell: "bash" | "sh" = "bash", wrappers: string[] = []): string[][] {
  const stubs = [
    ...wrappers.map(w => `${w}() { shift; "$@"; }`),
    ...programs.map(p => `${p}() { printf '%s${SEP}' "$#" "$@"; printf '\\n'; }`),
  ].join("\n")
  const out = execFileSync(shell, ["-c", `${stubs}\n${command}`], { encoding: "utf8", env: ENV })
  return out.split("\n").filter(Boolean).map(line => {
    const parts = line.split(SEP).slice(0, -1)
    return parts.slice(1, 1 + Number(parts[0]))
  })
}

const noCanary = () => expect(existsSync(canary)).toBe(false)

describe("parseBackgroundPid", () => {
  it("accepts the pid a `& echo $!` launch prints and nothing else", () => {
    expect(parseBackgroundPid("4242\n")).toBe("4242")
    expect(parseBackgroundPid(" 7 ")).toBe("7")
    expect(parseBackgroundPid("bash: nohup: command not found")).toBeNull()
    expect(parseBackgroundPid("12 34")).toBeNull()
    expect(parseBackgroundPid("")).toBeNull()
    expect(parseBackgroundPid(undefined)).toBeNull()
  })
})

describe("ESXi-side builders", () => {
  it("vmkfstools clone and delete receive the hostile paths as single arguments", () => {
    const descriptor = vmfsPath(hostileDs, hostileRel)
    const clone = vmfsPath(hostileDs, ".proxcenter-clone-j-disk0.vmdk")
    expect(descriptor).toBe(`/vmfs/volumes/${hostileDs}/${hostileRel}`)

    expect(argvOf(["vmkfstools"], vmkfstoolsCloneCommand(descriptor, clone), "sh")).toEqual([["-i", descriptor, clone, "-d", "thin"]])
    expect(argvOf(["vmkfstools"], vmkfstoolsDeleteCommand(clone), "sh")).toEqual([["-U", clone]])
    noCanary()
  })

  it("stat, dd, readlink and ls take one path argument", () => {
    const p = vmfsPath(hostileDs, hostileRel)
    const [statArgv] = argvOf(["stat"], fileSizeCommand(p), "sh")
    expect(statArgv).toEqual(["-c", "%s", p])
    expect(argvOf(["dd"], ddReadCommand(p), "sh")).toEqual([[`if=${p}`, "bs=4M"]])
    expect(argvOf(["readlink"], readlinkCommand(p), "sh")).toEqual([["-f", p]])
    expect(argvOf(["ls"], listDirCommand(p), "sh")).toEqual([["-la", p]])
    noCanary()
  })

  it("fileSizeCommand answers 0 when stat fails", () => {
    const out = execFileSync("sh", ["-c", `stat() { return 1; }\n${fileSizeCommand(hostileDs)}`], { encoding: "utf8", env: ENV })
    expect(out.trim()).toBe("0")
    noCanary()
  })

  it("authorized_keys deployment quotes the user-derived directory and the key", () => {
    const user = `r$(touch ${canary})`
    const key = `ssh-rsa AAAA'B"C$(touch ${canary}) proxcenter`
    expect(authorizedKeysDeployCommand(user, key, "etc")).toBe(
      `mkdir -p ${shellEscape(`/etc/ssh/keys-${user}`)} 2>/dev/null; echo ${shellEscape(key)} >> ${shellEscape(`/etc/ssh/keys-${user}/authorized_keys`)}; echo DEPLOYED`,
    )
    expect(authorizedKeysDeployCommand(user, key, "home")).toBe(
      `mkdir -p ~/.ssh 2>/dev/null; chmod 700 ~/.ssh; echo ${shellEscape(key)} >> ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys; echo DEPLOYED`,
    )
    // The home variant can run for real: ~ is the test's temp directory.
    const out = execFileSync("sh", ["-c", authorizedKeysDeployCommand(user, key, "home")], { encoding: "utf8", env: ENV })
    expect(out.trim()).toBe("DEPLOYED")
    expect(readFileSync(join(dir, ".ssh/authorized_keys"), "utf8")).toBe(`${key}\n`)
    noCanary()
  })

  it("authorized_keys revocation passes sed one escaped pattern and the key files", () => {
    const user = `r$(touch ${canary})`
    const cmd = authorizedKeysRevokeCommand(user, "AAAAB3Nza/C1yc2E.+x$(touch pwned)", "CLEANED")
    const [sedArgv] = argvOf(["sed"], cmd, "sh")
    expect(sedArgv).toEqual(["-i", "/AAAAB3Nza\\/C1yc2E\\.+x\\$(touch pwned)/d", `/etc/ssh/keys-${user}/authorized_keys`, `${dir}/.ssh/authorized_keys`])
    expect(cmd.endsWith("; echo 'CLEANED'")).toBe(true)
    noCanary()
  })
})

describe("node-side ssh wrappers", () => {
  const OPTS = "-o StrictHostKeyChecking=no -o LogLevel=ERROR"

  it("esxiSshCommand hands ssh the login and the whole remote command as single arguments", () => {
    const remote = vmkfstoolsCloneCommand(vmfsPath(hostileDs, hostileRel), "/vmfs/volumes/ds/c.vmdk")
    const user = `root$(touch ${canary})`
    const host = `esx "1" $(touch ${canary})`
    const [sshArgv] = argvOf(["ssh"], esxiSshCommand(`ssh ${OPTS}`, 22, user, host, remote))
    expect(sshArgv).toEqual([...OPTS.split(" "), "-p", "22", `${user}@${host}`, remote])
    // What ESXi's shell then makes of the remote command.
    expect(argvOf(["vmkfstools"], sshArgv.at(-1)!, "sh")).toEqual([["-i", vmfsPath(hostileDs, hostileRel), "/vmfs/volumes/ds/c.vmdk", "-d", "thin"]])
    noCanary()
  })

  it("esxiSshCommand refuses a port that is not a TCP port", () => {
    expect(() => esxiSshCommand("ssh", "22; id", "root", "esx", "ls")).toThrow(/Invalid SSH port/)
    expect(() => esxiSshCommand("ssh", 0, "root", "esx", "ls")).toThrow(/Invalid SSH port/)
  })

  it("sshpassEsxiCommand reads the raw password from stdin and keeps the login and remote command whole", () => {
    const password = `p'a"s$(touch ${canary}) \`id\` s`
    const cmd = sshpassEsxiCommand(OPTS, 2222, "root", `esx $(touch ${canary})`, fileSizeCommand(hostileDs))
    expect(cmd).not.toContain("p'a")
    const out = execFileSync("sh", ["-c", `sshpass() { printf '%s${SEP}' "$SSHPASS" "$@"; }\n${cmd}`], { encoding: "utf8", env: ENV, input: esxiPasswordStdin(password) })
    const [seenPassword, ...argv] = out.split(SEP).slice(0, -1)
    expect(seenPassword).toBe(password)
    expect(argv).toEqual(["-e", "ssh", ...OPTS.split(" "), "-p", "2222", `root@esx $(touch ${canary})`, fileSizeCommand(hostileDs)])
    noCanary()
  })

  it("esxiKeyLoginProbeCommand quotes the key path and the login", () => {
    const key = `${dir}/key $(touch ${canary})`
    const [argv] = argvOf(["ssh"], esxiKeyLoginProbeCommand(key, OPTS, 22, "root", "esx"))
    expect(argv).toEqual(["-i", key, ...OPTS.split(" "), "-p", "22", "root@esx", "echo KEYOK"])
    noCanary()
  })
})

describe("node-side file and image builders", () => {
  it("fileExistsCommand finds a file whose name holds shell characters, and reports a missing one", () => {
    // A real file name cannot hold "/", so the canary becomes relative and the shell runs in `dir`.
    const name = hostileDs.replaceAll(canary, "pwned")
    const file = join(dir, name)
    writeFileSync(file, "x")
    const run = (cmd: string) => execFileSync("bash", ["-c", cmd], { encoding: "utf8", env: ENV, cwd: dir }).trim()
    expect(run(fileExistsCommand(file))).toBe("EXISTS")
    expect(run(fileExistsCommand(join(dir, "missing", name)))).toBe("MISSING")
    noCanary()
  })

  it("sshfsMountCommand passes the options, the remote spec and the mount point as single arguments", () => {
    const remotePath = `/vmfs/volumes/${hostileDs}`
    const mountPath = join(dir, "mnt $(touch pwned)")
    const spec = { mountPath, options: "allow_other,reconnect,ssh_command=/tmp/w.sh", user: "root", host: "esx", remotePath }
    const [argv] = argvOf(["sshfs"], `mount() { :; }; findmnt() { echo nosymfollow; }; ${sshfsMountCommand(spec)}`)
    expect(argv).toEqual(["-o", spec.options, `root@esx:${remotePath}`, mountPath])
    expect(existsSync(mountPath)).toBe(true)

    // password_stdin: the password is the command's own stdin, raw, and
    // never part of the command line (sudo would log it).
    const password = `p'w$(touch ${canary})`
    const withPassword = sshfsMountCommand({ ...spec, options: `password_stdin,${spec.options}` })
    expect(withPassword).not.toContain("p'w")
    const out = execFileSync("bash", ["-c", `mount() { :; }; findmnt() { echo nosymfollow; }; sshfs() { IFS= read -r pw; printf '%s${SEP}' "$pw" "$@"; }\n${withPassword}`], { encoding: "utf8", env: ENV, input: password })
    expect(out.split(SEP).slice(0, -1)).toEqual([password, "-o", `password_stdin,${spec.options}`, `root@esx:${remotePath}`, mountPath])
    noCanary()
  })

  it("sshfsMountCommand keeps the datastore mounted only when the node follows none of its symbolic links", () => {
    const mountPath = join(dir, "mnt2")
    const run = (flags: string) => {
      const stubs = `sshfs() { :; }; mount() { printf 'mount %s\n' "$*"; }; findmnt() { echo ${flags}; }; fusermount() { printf 'fusermount %s\n' "$*"; }`
      const r = spawnSync("bash", ["-c", `${stubs}\n${sshfsMountCommand({ mountPath, options: "reconnect", user: "root", host: "esx", remotePath: "/vmfs/volumes/x" })}`], { encoding: "utf8", env: ENV })

      return { status: r.status, out: r.stdout }
    }
    const kept = run("rw,nosuid,nodev,relatime,nosymfollow")
    expect(kept).toEqual({ status: 0, out: `mount -o remount,bind,nosuid,nodev,nosymfollow ${mountPath}\n` })
    const refused = run("rw,nosuid,nodev,relatime")
    expect(refused.status).not.toBe(0)
    expect(refused.out).toContain(`fusermount -uz ${mountPath}`)
    expect(refused.out).toContain("nosymfollow")
  })

  it("qemuImgInfoCommand and qemuNbdServeCommand quote the image path", () => {
    const image = join(dir, hostileRel)
    expect(argvOf(["qemu-img"], qemuImgInfoCommand(image, "vmdk"), "bash", ["timeout"])).toEqual([["info", "-f", "vmdk", image]])
    expect(argvOf(["qemu-img"], qemuImgInfoCommand(image, "raw"), "bash", ["timeout"])).toEqual([["info", "-f", "raw", image]])
    const sock = `${dir}/nbd $(touch pwned).sock`
    expect(argvOf(["qemu-nbd"], qemuNbdServeCommand(sock, "raw", image))).toEqual([
      [`--fork`, `--persistent`, `--socket=${sock}`, `--format=raw`, `--cache=writeback`, `--aio=threads`, image],
    ])
    noCanary()
  })

  it("the convert and dd scripts, written through the heredoc, run their program once with quoted paths", () => {
    const source = join(dir, hostileRel)
    const output = join(dir, `out $(touch ${canary}).qcow2`)
    const progressFile = join(dir, "p.progress")
    const exitFile = join(dir, "p.exit")
    const script = join(dir, "convert.sh")

    execFileSync("bash", ["-c", writeScriptCommand(script, qemuImgConvertScript({ inputFormat: "raw", outputFormat: "qcow2", sourcePath: source, outputPath: output, progressFile, exitFile }), "CONVEOF")], { env: ENV })
    const body = readFileSync(script, "utf8")
    expect(argvOf(["qemu-img"], body)).toEqual([["convert", "-p", "-f", "raw", "-O", "qcow2", source, output]])
    expect(readFileSync(exitFile, "utf8").trim()).toBe("0")

    const device = join(dir, `dev $(touch ${canary})`)
    expect(argvOf(["dd"], ddCopyScript({ sourcePath: source, devicePath: device, progressFile, exitFile }))).toEqual([
      [`if=${source}`, `of=${device}`, "bs=4M", "status=progress"],
    ])
    noCanary()
  })

  it("writeScriptCommand keeps the form the orchestrator admits, and quotes any other path", () => {
    expect(writeScriptCommand("/tmp/x-1.sh", "echo a")).toBe("cat > \"/tmp/x-1.sh\" << 'PCEOF'\necho a\nPCEOF")
    expect(writeScriptCommand("/tmp/$(id) x", "echo a")).toMatch(/^cat > '\/tmp\/\$\(id\) x' << /)
  })

  it("writeScriptCommand refuses a body that would end its own heredoc", () => {
    expect(() => writeScriptCommand("/tmp/x.sh", "echo a\nPCEOF\necho b")).toThrow(/heredoc/)
  })

  it("backgroundBashCommand hands the inner command to bash as one argument", () => {
    const inner = `curl -K ${shellEscape(join(dir, hostileDs))} && echo done`
    const [argv] = argvOf(["nohup"], `${backgroundBashCommand(inner).replace(/ > \/dev\/null 2>&1 & echo \$!$/, "")}`)
    expect(argv).toEqual(["bash", "-c", inner])
    noCanary()
  })
})

describe("job scratch directory", () => {
  it("removes the job directory and its parent only when they are empty", () => {
    const root = mkdtempSync(join(tmpdir(), "pxc-jobdir-"))
    try {
      const parent = join(root, "proxcenter-xcpng-migration $(touch pwned)")
      const first = join(parent, "9709")
      const second = join(parent, "9710")
      execFileSync("mkdir", ["-p", first, second])
      writeFileSync(join(second, "proxcenter-mig-other-disk0.vhd"), "x")

      execFileSync("bash", ["-c", removeEmptyJobDirCommand(first)], { env: ENV, cwd: root })
      expect(existsSync(first)).toBe(false)
      expect(existsSync(second)).toBe(true)

      rmSync(join(second, "proxcenter-mig-other-disk0.vhd"))
      execFileSync("bash", ["-c", removeEmptyJobDirCommand(second)], { env: ENV, cwd: root })
      expect(existsSync(parent)).toBe(false)
      expect(existsSync(join(root, "pwned"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("VM args line", () => {
  // The line as Proxmox reads it: PVE::Tools::split_args is Perl's
  // Text::ParseWords::shellwords, run here as it is on the node.
  const writeAndSplit = (words: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "pxc-args-"))
    const conf = join(dir, "9707.conf")
    try {
      writeFileSync(conf, "boot: order=scsi0\n")
      execFileSync("bash", ["-c", appendArgsLineCommand(conf, words)], { env: ENV })
      const lines = readFileSync(conf, "utf8").split("\n").filter(Boolean)
      const argsLine = lines.find(l => l.startsWith("args: "))!.slice("args: ".length)
      const split = execFileSync("perl", ["-MText::ParseWords", "-e", String.raw`print join("\0", shellwords($ARGV[0]))`, "--", argsLine], { encoding: "utf8", env: ENV })

      return { lines, words: split.split("\0") }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it("keeps a source path with a space and a quote as one QEMU argument", () => {
    const drive = "file=/tmp/proxcenter-sshfs-j/s117a O'Brien/s117a O'Brien-flat.vmdk,format=raw,if=none,id=sshfs-disk0"
    const words = ["-device", "virtio-scsi-pci,id=scsihw0", "-drive", drive, "-device", "scsi-hd,drive=sshfs-disk0"]

    const out = writeAndSplit(words)

    expect(out.words).toEqual(words)
    expect(out.lines).toHaveLength(2)
  })

  it("keeps backslashes, quotes and shell characters as they are", () => {
    const drive = String.raw`file=/tmp/m/a\b c'd\'e "f" $(id) #;&|/é ü-flat.vmdk,format=raw`

    expect(writeAndSplit(["-drive", drive]).words).toEqual(["-drive", drive])
  })

  it("cannot add a QEMU option through a folder name", () => {
    const drive = "file=/tmp/m/pxc -name injected/disk-flat.vmdk,format=raw"

    expect(writeAndSplit(["-drive", drive]).words).toEqual(["-drive", drive])
  })

  it("leaves plain words as they are and refuses a line break", () => {
    expect(pveArgsWord("file.driver=nbd,file.path=/tmp/proxcenter-nbd-j-0.sock,format=raw")).toBe("file.driver=nbd,file.path=/tmp/proxcenter-nbd-j-0.sock,format=raw")
    expect(() => pveArgsWord("file=/tmp/a\nhookscript: local:snippets/x.sh")).toThrow(/control character/)
    expect(() => appendArgsLineCommand("/etc/pve/qemu-server/1.conf", ["-drive", "a\rb"])).toThrow(/control character/)
  })
})

describe("non-shell escapes", () => {
  it("qemuOptionValue doubles commas so a path cannot add a drive option", () => {
    expect(qemuOptionValue("/vmfs/volumes/ds,format=qcow2/a.vmdk")).toBe("/vmfs/volumes/ds,,format=qcow2/a.vmdk")
    expect(qemuOptionValue("/plain/path")).toBe("/plain/path")
  })

  it("curlConfigQuoted escapes quotes and backslashes and refuses line breaks", () => {
    expect(curlConfigQuoted("https://h/a b")).toBe('"https://h/a b"')
    expect(curlConfigQuoted('/tmp/x"\noutput = "/root/.ssh/authorized_keys'.replace("\n", ""))).toBe('"/tmp/x\\"output = \\"/root/.ssh/authorized_keys"')
    expect(curlConfigQuoted("C:\\x")).toBe('"C:\\\\x"')
    expect(() => curlConfigQuoted("a\nurl = \"evil\"")).toThrow(/control character/)
  })
})

/**
 * roadmap#217: virt-v2v runs detached in a process group of its own, so a
 * cancel reaches virt-v2v and every nbdkit, nbdcopy and appliance under it,
 * not only the bash wrapper whose pid the launch printed.
 */
describe("detached process group (roadmap#217)", () => {
  const sh = (command: string, shell: "bash" | "sh" = "bash") => execFileSync(shell, ["-c", command], { encoding: "utf8", env: ENV }).trim()
  /** Pids still in process group `pgid` (none once it is gone). */
  const groupMembers = (pgid: string) => sh(`ps -o pid= -g ${pgid} || true`).split("\n").map(l => l.trim()).filter(Boolean)
  const waitUntil = (cond: () => boolean) => {
    for (let i = 0; i < 50 && !cond(); i++) sh("sleep 0.1")
    return cond()
  }

  it("detachedProcessGroupCommand prints a pid that leads its own group, the command's children included", () => {
    const marker = join(dir, "started")
    const pid = parseBackgroundPid(sh(detachedProcessGroupCommand(`sleep 30 & touch ${shellEscape(marker)}; wait`)))
    expect(pid).not.toBeNull()
    try {
      expect(waitUntil(() => existsSync(marker))).toBe(true)
      expect(sh(`ps -o pgid= -p ${pid}`)).toBe(pid)
      // bash and its sleep child, both in the group the printed pid leads
      expect(groupMembers(pid!).length).toBe(2)
    } finally {
      sh(stopProcessGroupCommand(pid!, 1))
    }
  })

  it("detachedProcessGroupCommand still hands the inner command to bash as one argument", () => {
    const inner = `curl -K ${shellEscape(join(dir, hostileDs))} && echo done`
    const cmd = detachedProcessGroupCommand(inner)
    // The orchestrator allowlist matches on the `nohup bash` prefix.
    expect(cmd.startsWith("nohup bash -c ")).toBe(true)
    // Outer level: nohup gets `bash -c <script>`; inner level: that script hands
    // `inner` to setsid's bash as a single argument.
    const [outer] = argvOf(["nohup"], cmd.replace(/ > \/dev\/null 2>&1 & echo \$!$/, ""))
    expect(outer.slice(0, 2)).toEqual(["bash", "-c"])
    expect(outer[2].startsWith("exec setsid bash -c ")).toBe(true)
    const [argv] = argvOf(["setsid"], outer[2].replace(/^exec /, ""))
    expect(argv).toEqual(["bash", "-c", inner])
    noCanary()
  })

  for (const shell of ["bash", "sh"] as const) {
    it(`stopProcessGroupCommand stops the whole group with SIGTERM (${shell})`, () => {
      const pid = parseBackgroundPid(sh(detachedProcessGroupCommand("sleep 30 & sleep 30 & wait")))!
      expect(waitUntil(() => groupMembers(pid).length === 3)).toBe(true)
      expect(sh(stopProcessGroupCommand(pid, 5), shell)).toBe("STOPPED")
      expect(waitUntil(() => groupMembers(pid).length === 0)).toBe(true)
    })

    it(`stopProcessGroupCommand ends with SIGKILL when the group ignores SIGTERM (${shell})`, () => {
      const pid = parseBackgroundPid(sh(detachedProcessGroupCommand("trap '' TERM; sleep 30 & wait; sleep 30")))!
      expect(waitUntil(() => groupMembers(pid).length === 2)).toBe(true)
      expect(sh(stopProcessGroupCommand(pid, 1), shell)).toBe("KILLED")
      expect(waitUntil(() => groupMembers(pid).length === 0)).toBe(true)
    })
  }

  it("stopProcessGroupCommand answers STOPPED for a group that already ended", () => {
    const pid = parseBackgroundPid(sh(detachedProcessGroupCommand("true")))!
    expect(waitUntil(() => groupMembers(pid).length === 0)).toBe(true)
    expect(sh(stopProcessGroupCommand(pid, 1))).toBe("STOPPED")
  })

  it("stopProcessGroupCommand starts with `kill ` (orchestrator allowlist) and refuses what is not a single process group", () => {
    expect(stopProcessGroupCommand("4242").startsWith("kill ")).toBe(true)
    // -0 is the caller's own group and -1 every process it may signal.
    for (const bad of ["0", "1", "", "-5", "12 34", "4242; reboot", "01"]) {
      expect(() => stopProcessGroupCommand(bad)).toThrow(/process group/)
    }
    expect(() => stopProcessGroupCommand("4242", 0)).toThrow(/grace/)
  })
})

/**
 * roadmap#217, cold pipeline: its copies run from scripts, the ESXi host keeps
 * the clone workers the ssh started, and `pvesm free` alone does not prove a
 * volume is gone.
 */
describe("cold pipeline stop and cleanup builders (roadmap#217)", () => {
  const sh = (command: string, shell: "bash" | "sh" = "bash") => execFileSync(shell, ["-c", command], { encoding: "utf8", env: ENV }).trim()
  const groupMembers = (pgid: string) => sh(`ps -o pid= -g ${pgid} || true`).split("\n").map(l => l.trim()).filter(Boolean)
  const waitUntil = (cond: () => boolean) => {
    for (let i = 0; i < 50 && !cond(); i++) sh("sleep 0.1")
    return cond()
  }
  /** Running, not merely a zombie its parent (this test) has not reaped yet. */
  const alive = (pid: number) => {
    try {
      return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^[\s\S]*\) /, "")[0] !== "Z"
    } catch {
      return false
    }
  }

  it("detachedScriptCommand runs the script as the leader of its own group, children included", () => {
    // No slash in a file name: `cd` with no argument goes to HOME, the test dir, where the canary is.
    const script = join(dir, "copy $(cd; touch pwned) `cd; touch pwned` 'sq' \"dq\" ;&| name.sh")
    writeFileSync(script, "sleep 30 | cat &\nsleep 30 &\nwait\n")
    const cmd = detachedScriptCommand(script)
    expect(cmd.startsWith("nohup bash -c ")).toBe(true)
    const pid = parseBackgroundPid(sh(cmd))!
    expect(pid).not.toBeNull()
    try {
      // bash, the two sleeps and cat: the whole pipeline is in the group
      expect(waitUntil(() => groupMembers(pid).length === 4)).toBe(true)
      expect(sh(`ps -o pgid= -p ${pid}`)).toBe(pid)
    } finally {
      expect(sh(stopProcessGroupCommand(pid, 2))).toBe("STOPPED")
    }
    expect(waitUntil(() => groupMembers(pid).length === 0)).toBe(true)
    noCanary()
  })

  it("esxiCloneNamePrefix carries the job id and refuses anything a shell or grep would read", () => {
    expect(esxiCloneNamePrefix("cmx1g9nqm00057ase734sejh4")).toBe(".proxcenter-clone-cmx1g9nqm00057ase734sejh4-")
    for (const bad of ["", "a b", "a;b", "a'b", "a/b", "x".repeat(65)]) {
      expect(() => esxiCloneNamePrefix(bad)).toThrow(/job id/)
    }
  })

  describe("esxiStopCloneWorkersCommand", () => {
    const procs: ChildProcess[] = []
    /** A process whose command line names `path`, as vmkfstools or dd on the ESXi host do. */
    const worker = (path: string) => {
      const p = spawn("sh", ["-c", `while :; do sleep 0.2; done; : ${path}`], { stdio: "ignore" })
      procs.push(p)
      return p.pid!
    }
    afterEach(() => {
      for (const p of procs.splice(0)) p.kill("SIGKILL")
    })
    // busybox `ps -c` prints the world id first, then the cartel id, the name and the command line.
    const esxiPs = `ps() { /bin/ps -eo pid=,pid=,comm=,args=; }`

    it("kills the workers of this job's clones only", () => {
      const own = worker("/vmfs/volumes/ds1/.proxcenter-clone-jobA-disk0-flat.vmdk")
      const ownDd = worker("/vmfs/volumes/ds1/.proxcenter-clone-jobA-disk1.vmdk")
      const other = worker("/vmfs/volumes/ds1/.proxcenter-clone-jobAB-disk0.vmdk")
      const unrelated = worker("/vmfs/volumes/ds1/web-01/web-01-flat.vmdk")
      expect(waitUntil(() => [own, ownDd, other, unrelated].every(alive))).toBe(true)

      sh(`${esxiPs}\n${esxiStopCloneWorkersCommand("jobA")}`, "sh")

      expect(waitUntil(() => !alive(own) && !alive(ownDd))).toBe(true)
      expect(alive(other)).toBe(true)
      expect(alive(unrelated)).toBe(true)
    })

    it("succeeds when nothing is left to stop", () => {
      expect(() => sh(`${esxiPs}\n${esxiStopCloneWorkersCommand("jobA")}; echo done`, "sh")).not.toThrow()
    })
  })

  describe("pvesmFreeVerifiedCommand", () => {
    const VOL = "local-lvm:vm-120-disk-0"
    /**
     * A fake pvesm keeping the storage's volumes in a file. `free` removes the
     * volume unless KEEP is set (the removal failed, as for an LV in use);
     * `list` fails when LIST_FAILS is set, and forgets the volume once it has
     * been listed LATE times (a removal that completes in the background).
     */
    const pvesm = () => `D=${shellEscape(dir)}
pvesm() {
  case "$1" in
    free) printf '%s\n' "$*" >> "$D/argv"; echo "Removed volume '$2'"; [ -f "$D/KEEP" ] || : > "$D/vols" ;;
    list) printf '%s\n' "$*" >> "$D/argv"; [ -f "$D/LIST_FAILS" ] && return 1
      n=$(cat "$D/listed" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$D/listed"
      [ -f "$D/LATE" ] && [ $n -gt $(cat "$D/LATE") ] && : > "$D/vols"
      echo "Volid Format Type Size VMID"; cat "$D/vols" ;;
  esac
}`
    const run = (vols: string[], flags: Record<string, string> = {}, waitSec = 1) => {
      writeFileSync(join(dir, "vols"), vols.map(v => `${v} raw images 3221225472 120\n`).join(""))
      for (const [f, v] of Object.entries(flags)) writeFileSync(join(dir, f), v)
      return sh(`${pvesm()}\n${pvesmFreeVerifiedCommand(VOL, 120, waitSec)}`, "sh").split("\n")
    }

    it("prints VOLUME_FREED once the volume is no longer listed", () => {
      const out = run([VOL])
      expect(out.at(-1)).toBe("VOLUME_FREED")
      expect(out).toContain(`Removed volume '${VOL}'`)
      expect(readFileSync(join(dir, "argv"), "utf8").split("\n")[0]).toBe(`free ${VOL}`)
      expect(readFileSync(join(dir, "argv"), "utf8")).toContain("list local-lvm --vmid 120")
    })

    it("prints VOLUME_STILL_PRESENT when pvesm free reported success but the volume stayed", () => {
      expect(run([VOL], { KEEP: "" }).at(-1)).toBe("VOLUME_STILL_PRESENT")
    })

    it("waits for a removal that completes in the background", () => {
      expect(run([VOL], { KEEP: "", LATE: "2" }, 5).at(-1)).toBe("VOLUME_FREED")
    })

    it("prints VOLUME_UNVERIFIED when the storage cannot be listed", () => {
      expect(run([VOL], { LIST_FAILS: "" }).at(-1)).toBe("VOLUME_UNVERIFIED")
    })

    it("matches the whole volume id, not a longer one sharing its prefix", () => {
      expect(run([VOL, `${VOL}1`], { KEEP: "" }).at(-1)).toBe("VOLUME_STILL_PRESENT")
      expect(run([`${VOL}1`]).at(-1)).toBe("VOLUME_FREED")
    })

    it("starts with `pvesm free` (orchestrator allowlist) and refuses what is not a volume of a VMID", () => {
      expect(pvesmFreeVerifiedCommand(VOL, 120).startsWith("pvesm free ")).toBe(true)
      expect(() => pvesmFreeVerifiedCommand("vm-120-disk-0", 120)).toThrow(/volume id/)
      expect(() => pvesmFreeVerifiedCommand(":vm-120-disk-0", 120)).toThrow(/volume id/)
      expect(() => pvesmFreeVerifiedCommand(VOL, 0)).toThrow(/VMID/)
      expect(() => pvesmFreeVerifiedCommand(VOL, 120, -1)).toThrow(/wait/)
    })
  })
})
