import { describe, expect, it } from "vitest"

import { reportedSystemDrive } from "./guest-space-report"

const MB = 1024 * 1024
const disk = (path: string, freeMb: number) => ({ path, freeBytes: freeMb * MB })

describe("reportedSystemDrive (discussion 1657)", () => {
  it("reads C: on Windows, whatever the other drives hold", () => {
    expect(reportedSystemDrive([disk("D:\\", 5), disk("C:\\", 20.1)])).toEqual({ drive: "C:", freeMb: 20.1, neededMb: 100, room: "low" })
    expect(reportedSystemDrive([disk("D:\\", 5), disk("C:\\", 100)])).toMatchObject({ drive: "C:", room: "enough" })
  })

  it("asks virt-v2v's own figure on Linux, and never calls it low: Tools leave out the blocks reserved for root", () => {
    expect(reportedSystemDrive([disk("/", 60), disk("/boot", 500)])).toEqual({ drive: "/", freeMb: 60, neededMb: 100, room: "unsure" })
    expect(reportedSystemDrive([disk("/", 60)])).toEqual({ drive: "/", freeMb: 60, neededMb: 50, room: "enough" })
  })

  it("says nothing without the system drive in the report", () => {
    expect(reportedSystemDrive([])).toBeNull()
    expect(reportedSystemDrive(undefined)).toBeNull()
    expect(reportedSystemDrive([disk("D:\\", 5)])).toBeNull()
  })
})
