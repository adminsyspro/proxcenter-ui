import { execFileSync, spawn } from "node:child_process"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { markConversionCommand, conversionSweepCommand } from "./conversion-sweep"

const DIR = "/var/tmp/proxcenter-convert-job1"
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (what: () => boolean) => { for (let i = 0; i < 100 && !what(); i++) await new Promise(r => setTimeout(r, 20)) }

describe.skipIf(process.platform !== "linux")("processes a conversion leaves behind", () => {
  const started: number[] = []
  let dir = ""

  afterEach(() => {
    for (const pid of started.splice(0)) { try { process.kill(pid, "SIGKILL") } catch { /* already gone */ } }
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  /** A process of that name, started as virt-v2v starts it: a child of a shell that set the marker. */
  async function run(name: string, shellPrefix: string): Promise<number> {
    if (!dir) {
      dir = mkdtempSync(join(tmpdir(), "conversion-sweep-"))
      for (const n of ["passt", "qemu-system-x86", "kvm"]) copyFileSync("/bin/sh", join(dir, n))
    }
    // A shell waiting on its input: /bin/sleep may be a multi-call binary that refuses another name.
    const child = spawn("sh", ["-c", `${shellPrefix}exec "${join(dir, name)}" -c 'read x'`], { stdio: ["pipe", "ignore", "ignore"] })
    child.on("error", () => {})
    started.push(child.pid!)
    await until(() => execFileSync("sh", ["-c", `cat /proc/${child.pid}/comm`]).toString().trim() === name)
    return child.pid!
  }

  it("stops the passt and the appliance of this conversion, and nothing else", { timeout: 15_000 }, async () => {
    const mark = `${markConversionCommand(DIR)}; `
    const mine = [await run("passt", mark), await run("qemu-system-x86", mark)]
    const others = [
      await run("passt", `${markConversionCommand(`${DIR}0`)}; `),
      await run("qemu-system-x86", `${markConversionCommand(`${DIR}0`)}; `),
      await run("passt", ""),
      await run("qemu-system-x86", ""),
      await run("kvm", mark),
    ]
    expect([...mine, ...others].every(alive)).toBe(true)
    execFileSync("sh", ["-c", conversionSweepCommand(DIR)])
    await until(() => !mine.some(alive))
    expect(mine.map(alive)).toEqual([false, false])
    expect(others.every(alive)).toBe(true)
  })

  it("does nothing, without failing, when none is left", () => {
    expect(execFileSync("sh", ["-c", `${conversionSweepCommand(DIR)}; echo done`]).toString()).toBe("done\n")
  })
})
