import { describe, it, expect, vi } from "vitest"
import { spawnSync } from "node:child_process"

import { describeInspectionProbe, inspectionProbeScript, isInspectionFailure, parseInspectionProbe, runInspectionProbe } from "./inspection-probe"

// The report the probe printed on pve1 for w22-i1000 (Windows Server 2022, lab 21/12/2026).
const rootW22 = "root /dev/sda1 $WinREAgent/BOOTNXT/Boot/Documents and Settings/PerfLogs/Program Files/ProgramData/Recovery/System Volume Information/Users/Windows/bootmgr/pagefile.sys/"
const windowsOk = [
  "fs /dev/sda1",
  rootW22,
  "path /dev/sda1 /windows /Windows dir",
  "path /dev/sda1 /windows/system32 /Windows/System32 dir",
  "path /dev/sda1 /windows/system32/config /Windows/System32/config dir",
  "path /dev/sda1 /windows/system32/cmd.exe /Windows/System32/cmd.exe file",
]
const report = (...lines: string[]) => lines.join("\n")

describe("isInspectionFailure", () => {
  it("recognises virt-v2v's two ways of saying it found no operating system", () => {
    expect(isInspectionFailure("virt-v2v-in-place: error: inspection could not detect the source guest (or physical machine).")).toBe(true)
    expect(isInspectionFailure('{ "message": "No root device found in this operating system image.", "type": "error" }')).toBe(true)
    expect(isInspectionFailure("virt-v2v: error: filesystem was mounted read-only")).toBe(false)
  })
})

describe("inspectionProbeScript", () => {
  const script = inspectionProbeScript(["/var/lib/vz/i1602/disk0.qcow2", "/tmp/it's.qcow2"], "qcow2")

  it("opens the disks read-only, in the given format, each quoted", () => {
    expect(script).toContain("guestfish --listen --ro --format=qcow2 -a '/var/lib/vz/i1602/disk0.qcow2' -a '/tmp/it'\\''s.qcow2'")
    expect(script).toContain(`g mount-ro "$dev" /`)
    expect(script).not.toMatch(/g mount "|g mount-options|g mount-vfs/)
    // without one, each disk is opened in the format its name gives
    expect(inspectionProbeScript(["/x.vmdk", "/y.raw", "/z.vhd"])).toContain("guestfish --listen --ro --format=vmdk -a '/x.vmdk' --format=raw -a '/y.raw' --format=vpc -a '/z.vhd'")
  })

  it("bounds every guestfish call and always closes the appliance", () => {
    expect(script).toContain('g() { timeout 60 guestfish --remote -- "$@" 2>&1; }')
    expect(script.trim().split("\n").slice(-3)).toEqual(["echo end", "g exit >/dev/null", ")"])
  })

  it("checks what libguestfs checks: the Linux lookalikes, then the Windows system paths", () => {
    expect(script).toContain("for n in etc bin share local src log run spool;")
    expect(script).toContain("for f in etc/fstab etc/hosts grub/menu.lst grub/grub.conf grub2/grub.cfg;")
    expect(script).toContain("for p in /windows /windows/system32 /windows/system32/config /windows/system32/cmd.exe;")
  })

  it("is valid bash", () => {
    const r = spawnSync("bash", ["-n"], { input: script })
    expect(r.status).toBe(0)
  })
})

describe("parseInspectionProbe", () => {
  it("reads the facts of each filesystem", () => {
    const { fses } = parseInspectionProbe(report(...windowsOk, "dir /dev/sda1 /etc", "file /dev/sda1 /etc/hosts", "fs /dev/sda2", "mount /dev/sda2 failed libguestfs: error: mount: dirty"))
    expect(fses.map(f => f.dev)).toEqual(["/dev/sda1", "/dev/sda2"])
    expect(fses[0].root).toContain("Documents and Settings")
    expect(fses[0].dirs).toEqual(new Set(["etc"]))
    expect(fses[0].files).toEqual(new Set(["etc/hosts"]))
    expect(fses[0].paths.get("/windows/system32/cmd.exe")).toEqual({ found: "/Windows/System32/cmd.exe", kind: "file" })
    expect(fses[1].mountError).toBe("libguestfs: error: mount: dirty")
  })

  it("keeps an appliance error and ignores stray lines", () => {
    expect(parseInspectionProbe("noise\nerror the libguestfs appliance could not be opened\n")).toEqual({ error: "the libguestfs appliance could not be opened", finished: false, fses: [] })
    expect(parseInspectionProbe("fs /dev/sda1\nend\n").finished).toBe(true)
  })
})

describe("describeInspectionProbe", () => {
  it("names folders that make libguestfs take C: for a Linux /usr/local (lab 19/12)", () => {
    const msg = describeInspectionProbe(report(...windowsOk, "dir /dev/sda1 /etc", "dir /dev/sda1 /bin", "dir /dev/sda1 /share"))
    expect(msg).toBe("Guest inspection found no operating system: on /dev/sda1, the root of C: holds the folders etc, bin and share, which libguestfs takes for a Linux /usr/local, so it never looks for Windows there. Rename or move them in the source guest, then migrate again")
  })

  it("follows libguestfs's order: /boot, a Linux root, /usr, /var", () => {
    expect(describeInspectionProbe(report(...windowsOk, "file /dev/sda1 /grub/grub.conf"))).toContain("C:\\grub\\grub.conf exists, which libguestfs takes for a Linux /boot")
    expect(describeInspectionProbe(report(...windowsOk, "dir /dev/sda1 /etc", "dir /dev/sda1 /bin", "file /dev/sda1 /etc/fstab", "dir /dev/sda1 /share")))
      .toContain("the root of C: holds the folders etc and bin and the file etc\\fstab, which libguestfs takes for a Linux system")
    expect(describeInspectionProbe(report(...windowsOk, "dir /dev/sda1 /etc", "dir /dev/sda1 /bin", "file /dev/sda1 /etc/hosts"))).toContain("the file etc\\hosts")
    expect(describeInspectionProbe(report(...windowsOk, ...["bin", "local", "share", "src"].map(d => `dir /dev/sda1 /${d}`)))).toContain("which libguestfs takes for a Linux /usr")
    expect(describeInspectionProbe(report(...windowsOk, ...["log", "run", "spool"].map(d => `dir /dev/sda1 /${d}`)))).toContain("which libguestfs takes for a Linux /var")
  })

  it("leaves partial lookalikes to the Windows check", () => {
    // etc, bin and share with a local folder: libguestfs goes on to Windows
    const msg = describeInspectionProbe(report(...windowsOk, ...["etc", "bin", "share", "local"].map(d => `dir /dev/sda1 /${d}`)))
    expect(msg).toMatch(/looks right/)
  })

  it("says which Windows system path is not what libguestfs wants", () => {
    const swap = (from: string, to: string) => report(...windowsOk.map(l => l === from ? to : l))
    expect(describeInspectionProbe(swap(windowsOk[5], "path /dev/sda1 /windows/system32/cmd.exe /Windows/System32/cmd.exe link unsupported reparse point")))
      .toBe("Guest inspection found no operating system: on /dev/sda1, C:\\Windows\\System32\\cmd.exe is a reparse point (unsupported reparse point), not a plain file, and libguestfs only recognises Windows when the folders and cmd.exe are plain ones")
    expect(describeInspectionProbe(swap(windowsOk[4], "path /dev/sda1 /windows/system32/config /Windows/System32/config link"))).toContain("C:\\Windows\\System32\\config is a reparse point, not a folder")
    expect(describeInspectionProbe(swap(windowsOk[3], "path /dev/sda1 /windows/system32 error libguestfs: error: case_sensitive_path: Input/output error")))
      .toContain("C:\\windows\\system32 cannot be read (libguestfs: error: case_sensitive_path: Input/output error)")
    expect(describeInspectionProbe(swap(windowsOk[5], "path /dev/sda1 /windows/system32/cmd.exe /Windows/System32/cmd.exe missing"))).toContain("C:\\Windows\\System32\\cmd.exe is missing")
    expect(describeInspectionProbe(swap(windowsOk[5], "path /dev/sda1 /windows/system32/cmd.exe /Windows/System32/cmd.exe other"))).toContain("cmd.exe is not a plain file")
    expect(describeInspectionProbe(swap(windowsOk[4], "path /dev/sda1 /windows/system32/config /Windows/System32/config file"))).toContain("config is not a folder")
  })

  it("names a root that could not even be listed", () => {
    const msg = describeInspectionProbe(report("fs /dev/sda2", "root /dev/sda2 ", "path /dev/sda2 /windows error libguestfs: error: readdir: Input/output error"))
    expect(msg).toContain("on /dev/sda2, C:\\windows cannot be read (libguestfs: error: readdir: Input/output error)")
  })

  it("picks the partition that holds Windows over the boot partition", () => {
    const boot = ["fs /dev/sda1", "root /dev/sda1 Boot/bootmgr/", "path /dev/sda1 /windows /windows missing"]
    const sys = windowsOk.map(l => l.replaceAll("/dev/sda1", "/dev/sda2"))
    expect(describeInspectionProbe(report(...boot, ...sys, "dir /dev/sda2 /log", "dir /dev/sda2 /run", "dir /dev/sda2 /spool"))).toContain("on /dev/sda2, the root of C: holds the folders log, run and spool")
  })

  it("says so when everything libguestfs checks looks right, with the root to look at", () => {
    const msg = describeInspectionProbe(report(...windowsOk))
    expect(msg).toMatch(/^Guest inspection found no operating system, though \/dev\/sda1 holds a Windows folder that looks right/)
    expect(msg).toContain("Root of /dev/sda1: $WinREAgent, BOOTNXT, Boot, Documents and Settings")
  })

  it("reports filesystems that do not mount, or hold no Windows", () => {
    expect(describeInspectionProbe(report("fs /dev/sda2", "mount /dev/sda2 failed libguestfs: error: mount: unclean"))).toBe("Guest inspection found no operating system: /dev/sda2 could not be mounted (libguestfs: error: mount: unclean)")
    expect(describeInspectionProbe(report("fs /dev/sdb1", "root /dev/sdb1 data/", "path /dev/sdb1 /windows /windows missing")))
      .toBe("Guest inspection found no operating system: none of the NTFS filesystems holds a Windows folder: /dev/sdb1 (data)")
    expect(describeInspectionProbe(report("fs /dev/sdb1", "path /dev/sdb1 /windows /windows missing"))).toContain("/dev/sdb1 (empty)")
  })

  it("says when nothing could be examined", () => {
    expect(describeInspectionProbe("error libguestfs: error: could not create appliance")).toBe("Guest inspection found no operating system, and the disks could not be examined: libguestfs: error: could not create appliance")
    expect(describeInspectionProbe("end")).toBe("Guest inspection found no operating system: no NTFS filesystem on the disks")
    expect(describeInspectionProbe("")).toBe("Guest inspection found no operating system, and the examination of the disks stopped before it could say why")
  })
})

describe("runInspectionProbe", () => {
  const ok = (output = "") => ({ success: true, output })

  it("runs the probe detached, waits for it, describes it and removes its files", async () => {
    const polls = ["RUNNING", "done"]
    const ssh = vi.fn(async (cmd: string) => {
      if (cmd.startsWith("cat ") && cmd.includes("inspect-probe.done")) return ok(polls.shift())
      if (cmd.startsWith("cat ") && cmd.includes("inspect-probe.txt")) return ok(report(...windowsOk, "dir /dev/sda1 /etc", "dir /dev/sda1 /bin", "dir /dev/sda1 /share"))
      return ok()
    })
    const msg = await runInspectionProbe(ssh, "/var/tmp/v2v-j1", ["/var/tmp/v2v-j1/disk-0.vmdk"], { pollMs: 1 })
    expect(msg).toMatch(/Linux \/usr\/local/)
    const cmds = ssh.mock.calls.map(c => c[0])
    expect(cmds[0]).toMatch(/^mkdir -p '\/var\/tmp\/v2v-j1' && rm -f '\/var\/tmp\/v2v-j1\/inspect-probe\.txt' '\/var\/tmp\/v2v-j1\/inspect-probe\.done' && nohup bash -c '/)
    expect(cmds[0]).toContain("guestfish --listen --ro --format=vmdk -a ")
    expect(cmds.at(-1)).toBe("rm -f '/var/tmp/v2v-j1/inspect-probe.txt' '/var/tmp/v2v-j1/inspect-probe.done'")
  })

  it("gives up quietly: no disk, a refused launch, a probe that never ends, a failed read, an SSH error", async () => {
    const never = vi.fn(async (_cmd: string) => ok("RUNNING"))
    expect(await runInspectionProbe(never, "/w", [])).toBeNull()
    expect(never).not.toHaveBeenCalled()
    expect(await runInspectionProbe(vi.fn(async (_cmd: string) => ({ success: false })), "/w", ["/d"], { pollMs: 1 })).toBeNull()
    expect(await runInspectionProbe(never, "/w", ["/d"], { pollMs: 1, timeoutMs: 5 })).toBeNull()
    expect(never.mock.calls.at(-1)?.[0]).toMatch(/^rm -f /)
    const unreadable = vi.fn(async (cmd: string) => cmd.includes("inspect-probe.done") ? ok("done") : cmd.includes("inspect-probe.txt") ? { success: false } : ok())
    expect(await runInspectionProbe(unreadable, "/w", ["/d"], { pollMs: 1 })).toBeNull()
    const broken = vi.fn(async (cmd: string) => { if (cmd.startsWith("rm -f")) throw new Error("gone"); throw new Error("ssh down") })
    expect(await runInspectionProbe(broken, "/w", ["/d"], { pollMs: 1 })).toBeNull()
  })
})
