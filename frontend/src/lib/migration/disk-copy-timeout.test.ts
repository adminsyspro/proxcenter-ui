import { describe, expect, it } from "vitest"
import { DISK_COPY_MIN_TIMEOUT_MS, conversionTimeoutMs, diskCopyTimeoutMs } from "./disk-copy-timeout"

const HOUR = 3_600_000

describe("diskCopyTimeoutMs", () => {
  it("keeps four hours for ordinary disks and unknown sizes", () => {
    expect(DISK_COPY_MIN_TIMEOUT_MS).toBe(4 * HOUR)
    for (const size of [undefined, 0, Number.NaN, 100 * 1024 ** 3]) expect(diskCopyTimeoutMs(size)).toBe(4 * HOUR)
  })

  it("gives a 5 TB disk the time a slow storage needs", () => {
    expect(diskCopyTimeoutMs(5 * 1024 ** 4)).toBeGreaterThan(70 * HOUR)
  })
})

describe("conversionTimeoutMs", () => {
  it("keeps eight hours for ordinary VMs and unknown sizes", () => {
    for (const size of [0, Number.NaN, 100 * 1024 ** 3]) expect(conversionTimeoutMs(size)).toBe(8 * HOUR)
  })

  it("follows the size of a VM of several TB", () => {
    expect(conversionTimeoutMs(5 * 1024 ** 4)).toBeGreaterThan(70 * HOUR)
  })
})
