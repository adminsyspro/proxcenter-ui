import { describe, expect, it, vi } from "vitest"

import { resolveHypervDiskPaths } from "./hyperv-disks"

function fakeExec(handler: (command: string) => string | undefined) {
  return vi.fn(async (command: string) => ({ success: true, output: handler(command) }))
}

describe("resolveHypervDiskPaths", () => {
  it("keeps an existing path verbatim without searching", async () => {
    const requested = "/mnt/hyperv/vm/disk.vhdx"
    const exec = fakeExec(command => command.startsWith("test -f ") ? `/mnt/hyperv\n${requested}\n` : undefined)

    await expect(resolveHypervDiskPaths([requested], exec)).resolves.toEqual({ paths: [requested], notes: [] })
    expect(exec).toHaveBeenCalledOnce()
    expect(exec.mock.calls.some(([command]) => command.startsWith("find "))).toBe(false)
  })

  it("replaces a missing path when exactly one matching file is found", async () => {
    const requested = "/mnt/hyperv/old/disk.vhdx"
    const replacement = "/mnt/hyperv/new/disk.vhdx"
    const exec = fakeExec(command => {
      if (command.startsWith("test -f ")) return command.includes(replacement) ? `/mnt/hyperv\n${replacement}\n` : "no"
      if (command.includes("-iname 'disk.vhdx'")) return `${replacement}\n`
    })

    const result = await resolveHypervDiskPaths([requested], exec)
    expect(result.paths).toEqual([replacement])
    expect(result.notes).toHaveLength(1)
    expect(result.notes[0]).toContain(requested)
    expect(result.notes[0]).toContain(replacement)
  })

  it("rejects when several files have the requested basename", async () => {
    const exec = fakeExec(command => {
      if (command.startsWith("test -f ")) return "no"
      if (command.includes("-iname 'disk.vhdx'")) return "/mnt/hyperv/a/disk.vhdx\n/mnt/hyperv/b/disk.vhdx\n"
    })

    await expect(resolveHypervDiskPaths(["/mnt/hyperv/missing/disk.vhdx"], exec)).rejects.toThrow("Several files named")
  })

  it("lists visible inventory when the requested disk cannot be found", async () => {
    const exec = fakeExec(command => {
      if (command.startsWith("test -f ")) return "no"
      if (command.includes("-iname 'missing.vhdx'")) return ""
      if (command.includes("head -40")) return "/mnt/hyperv/a.vhdx\n/mnt/hyperv/b.vhd\n"
    })

    await expect(resolveHypervDiskPaths(["/mnt/hyperv/missing.vhdx"], exec)).rejects.toThrow(
      /Disk file not found[\s\S]*\/mnt\/hyperv\/a\.vhdx[\s\S]*\/mnt\/hyperv\/b\.vhd/,
    )
  })

  it("reports when no VHDX or VHD file is visible anywhere", async () => {
    const exec = fakeExec(command => command.startsWith("test -f ") ? "no" : "")
    await expect(resolveHypervDiskPaths(["/mnt/hyperv/missing.vhdx"], exec)).rejects.toThrow("No VHDX/VHD file is visible")
  })

  it("reads the mount of the job, and names the files as the dialog does", async () => {
    const at = (path: string) => `/mnt/hyperv-job1/${path}`
    let found = [at("new/a disk.vhdx")]
    const exec = fakeExec(command => {
      if (command.startsWith("test -f ")) return command.includes("/new/") ? `/mnt/hyperv-job1\n${found[0]}\n` : "no"
      if (command.startsWith("find /mnt/hyperv-job1 ")) return found.join("\n")
    })
    const resolve = () => resolveHypervDiskPaths(["/mnt/hyperv/old/a disk.vhdx"], exec, "/mnt/hyperv-job1")

    await expect(resolve()).resolves.toEqual({
      paths: [found[0]], notes: ["/mnt/hyperv/old/a disk.vhdx not found, using /mnt/hyperv/new/a disk.vhdx"],
    })
    expect(exec.mock.calls.every(([command]) => !command.includes("/mnt/hyperv/"))).toBe(true)
    // Bare root, not quoted: the orchestrator allowlist matches it by prefix.
    expect(exec.mock.calls[1][0]).toContain("find /mnt/hyperv-job1 ")
    expect(exec.mock.calls[1][0]).toContain("-iname 'a disk.vhdx'")

    found = [at("x/a disk.vhdx"), at("y/a disk.vhdx")]
    await expect(resolve()).rejects.toThrow("(/mnt/hyperv/x/a disk.vhdx, /mnt/hyperv/y/a disk.vhdx)")
  })

  it("searches a name, not a pattern", async () => {
    const exec = fakeExec(command => command.startsWith("test -f ") ? "no" : "")
    await expect(resolveHypervDiskPaths(["/mnt/hyperv/c*[a]?.vhdx"], exec)).rejects.toThrow("not found")
    expect(exec.mock.calls[1][0]).toContain(String.raw`-iname 'c\*\[a]\?.vhdx'`)
  })
})

describe("resolveHypervDiskPaths stays on the share", () => {
  it.each([
    "/mnt/hyperv/../../var/lib/vz/images/100/vm-100-disk-0.vhdx",
    "/mnt/hyperv/./a.vhdx",
    "/etc/pve/a.vhdx",
    "/mnt/hyperv-other/a.vhdx",
    "/mnt/hyperv/a\n.vhdx",
    "a.vhdx",
  ])("refuses %j before any command", async path => {
    const exec = fakeExec(() => "no")
    await expect(resolveHypervDiskPaths([path], exec)).rejects.toThrow(/not a path of the Hyper-V share/)
    expect(exec).not.toHaveBeenCalled()
  })

  it.each(["/mnt/hyperv/a.qcow2", "/mnt/hyperv/a.vmdk", "/mnt/hyperv/a.raw", "/mnt/hyperv/a"])("refuses %s, which is no Hyper-V disk", async path => {
    const exec = fakeExec(() => "no")
    await expect(resolveHypervDiskPaths([path], exec)).rejects.toThrow(/VHDX and VHD/)
    expect(exec).not.toHaveBeenCalled()
  })

  it.each([5, null, {}, ["/mnt/hyperv/a.vhdx"]])("refuses %j, which is no text", async path => {
    await expect(resolveHypervDiskPaths([path as any], fakeExec(() => "no"))).rejects.toThrow()
  })

  it("refuses a link that leaves the share", async () => {
    const exec = fakeExec(command => command.startsWith("test -f ") ? "/mnt/hyperv\n/var/lib/vz/images/100/x.raw\n" : undefined)
    await expect(resolveHypervDiskPaths(["/mnt/hyperv/a.vhdx"], exec)).rejects.toThrow(/leads outside/)
  })

  it("ignores a search result outside the share", async () => {
    const exec = fakeExec(command => {
      if (command.startsWith("test -f ")) return "no"
      if (command.includes("-iname 'disk.vhdx'")) return "/mnt/hyperv/a\n/disk.vhdx\n"
    })
    await expect(resolveHypervDiskPaths(["/mnt/hyperv/x/disk.vhdx"], exec)).rejects.toThrow(/not found/)
  })
})
