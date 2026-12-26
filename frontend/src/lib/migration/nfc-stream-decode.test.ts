import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateSync } from "node:zlib"

import { diskFormatOf } from "./disk-format"
import {
  DECODED_DISK_EXTENSION,
  DECODER_CHECK_COMMAND,
  DECODE_CURL_OUTPUT,
  DECODE_EXIT_BASE,
  NFC_STREAM_DECODE_SCRIPT,
  decodeDownloadCommand,
  decodeFailureMessage,
  needsStreamDecode,
} from "./nfc-stream-decode"
import { parseNfcStreamProbe } from "./nfc-stream-probe"

const SECTOR = 512
const GRAIN = 128 * SECTOR
const TiB = 1024 ** 4

interface Grain { lba: number; data?: Buffer; raw?: Buffer }

/** A stream as vCenter sends it: header, descriptor, grain markers, one metadata marker, end of stream. */
function buildStream(o: { capacity: number; grains: Grain[]; end?: boolean; algorithm?: number }): Buffer {
  const header = Buffer.alloc(SECTOR)
  header.write("KDMV", 0, "ascii")
  header.writeUInt32LE(3, 4)
  header.writeUInt32LE(0x30001, 8)
  header.writeBigUInt64LE(BigInt(o.capacity / SECTOR), 12)
  header.writeBigUInt64LE(BigInt(128), 20)
  header.writeBigUInt64LE(BigInt(3), 64)
  header.writeUInt16LE(o.algorithm ?? 1, 77)
  const parts = [header, Buffer.alloc(2 * SECTOR)]
  const metadata = (type: number, sectors: number) => {
    const m = Buffer.alloc(SECTOR * (1 + sectors), 0xee)
    m.fill(0, 0, SECTOR)
    m.writeBigUInt64LE(BigInt(sectors), 0)
    m.writeUInt32LE(type, 12)
    return m
  }
  for (const g of o.grains) {
    const z = g.raw ?? deflateSync(g.data!)
    const m = Buffer.alloc(Math.ceil((12 + z.length) / SECTOR) * SECTOR)
    m.writeBigUInt64LE(BigInt(g.lba), 0)
    m.writeUInt32LE(z.length, 8)
    z.copy(m, 12)
    parts.push(m, metadata(1, 4))
  }
  if (o.end !== false) parts.push(metadata(2, 1), metadata(3, 1), Buffer.alloc(SECTOR))
  return Buffer.concat(parts)
}

/** Incompressible, so a grain spans many reads of the pipe. */
function noise(seed: number, length = GRAIN): Buffer {
  const b = Buffer.alloc(length)
  let x = seed
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    b[i] = x >>> 16
  }
  return b
}

let dir: string
let script: string
let out: string
let status: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nfc-decode-"))
  script = join(dir, "decode.pl")
  out = join(dir, "disk-0.nfcraw")
  status = join(dir, "status")
  writeFileSync(script, NFC_STREAM_DECODE_SCRIPT)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const decode = (stream: Buffer, target = out) =>
  spawnSync("perl", [script, target, status], { input: stream, encoding: "utf8" })

function readAt(offset: number, length: number): Buffer {
  const fd = openSync(out, "r")
  try {
    const b = Buffer.alloc(length)
    readSync(fd, b, 0, length, offset)
    return b
  } finally {
    closeSync(fd)
  }
}

describe("needsStreamDecode", () => {
  it("keeps the plain download while every disk fits what a VMDK can address", () => {
    expect(needsStreamDecode([100 * 1024 ** 3, 1.8 * TiB])).toBe(false)
  })

  it("decodes when one disk may exceed 2 TiB on the wire, incompressible data growing slightly", () => {
    expect(needsStreamDecode([60 * 1024 ** 3, 5 * TiB])).toBe(true)
    expect(needsStreamDecode([1.99 * TiB])).toBe(true)
  })

  it("decodes when a capacity is unknown, since any disk can be decoded", () => {
    expect(needsStreamDecode([100 * 1024 ** 3, 0])).toBe(true)
  })
})

describe("the decoded disk", () => {
  it("is opened as raw by the tools that go by the name", () => {
    expect(diskFormatOf(`/t/disk-0.${DECODED_DISK_EXTENSION}`)).toBe("raw")
  })

  it("needs a perl module the check finds", () => {
    expect(spawnSync("bash", ["-c", DECODER_CHECK_COMMAND], { encoding: "utf8" }).stdout).toBe("ok")
  })
})

describe("NFC_STREAM_DECODE_SCRIPT", () => {
  it("writes every grain at its 64-bit disk address, past 2 TiB included, and leaves the rest sparse", () => {
    const far = 4 * TiB
    const first = noise(1)
    const last = noise(2)
    const r = decode(buildStream({ capacity: 5 * TiB, grains: [{ lba: 0, data: first }, { lba: far / SECTOR, data: last }] }))

    expect(r.stderr).toBe("")
    expect(r.status).toBe(0)
    expect(statSync(out).size).toBe(5 * TiB)
    expect(statSync(out).blocks * 512).toBeLessThan(10 * GRAIN)
    expect(readAt(0, GRAIN).equals(first)).toBe(true)
    expect(readAt(far, GRAIN).equals(last)).toBe(true)
    expect(readAt(GRAIN, GRAIN).equals(Buffer.alloc(GRAIN))).toBe(true)
  })

  it("reports the wire bytes, the position and the end of stream in the probe's format", () => {
    const stream = buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 0, data: noise(1) }, { lba: 5 * 128, data: noise(2) }] })
    decode(stream)
    expect(parseNfcStreamProbe(readFileSync(status, "utf8"))).toEqual({
      size: stream.length, pos: stream.length, position: 6 * GRAIN, capacity: 10 * GRAIN, eos: true,
    })
  })

  it("does not allocate a grain of zeros", () => {
    expect(decode(buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 0, data: Buffer.alloc(GRAIN) }] })).status).toBe(0)
    expect(statSync(out)).toMatchObject({ size: 10 * GRAIN, blocks: 0 })
  })

  it("cuts the last grain at the capacity of the disk", () => {
    const capacity = GRAIN + 3 * SECTOR
    const tail = noise(3)
    expect(decode(buildStream({ capacity, grains: [{ lba: 128, data: tail }] })).status).toBe(0)
    expect(statSync(out).size).toBe(capacity)
    expect(readAt(GRAIN, 3 * SECTOR).equals(tail.subarray(0, 3 * SECTOR))).toBe(true)
  })

  it("fails on a stream that stops before its end marker", () => {
    const whole = buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 0, data: noise(1) }] })
    for (const cut of [whole.subarray(0, 100), whole.subarray(0, 5000), whole.subarray(0, whole.length - SECTOR)]) {
      const r = decode(cut)
      expect(r.status).toBe(2)
      expect(r.stderr).toContain("ended before its end-of-stream marker")
    }
  })

  it("fails on anything that is not a compressed VMDK stream", () => {
    const html = decode(Buffer.from("<html>error</html>".padEnd(SECTOR * 4)))
    expect(html.status).toBe(3)
    expect(html.stderr).toContain("not a VMDK stream")
    expect(decode(buildStream({ capacity: 10 * GRAIN, grains: [], algorithm: 0 })).status).toBe(3)
  })

  it("fails on a corrupt grain and on one outside the disk instead of writing it", () => {
    const corrupt = decode(buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 0, raw: Buffer.alloc(900, 0xab) }] }))
    expect(corrupt.status).toBe(3)
    expect(corrupt.stderr).toContain("grain at sector 0")
    const outside = decode(buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 11 * 128, data: noise(1) }] }))
    expect(outside.status).toBe(3)
    expect(outside.stderr).toContain("outside the disk")
    const short = decode(buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 0, data: noise(1, 512) }] }))
    expect(short.status).toBe(3)
  })

  it("names the file and the system error when the disk cannot be written", () => {
    const r = decode(buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 0, data: noise(1) }] }), "/dev/full")
    expect(r.status).toBe(4)
    expect(r.stderr).toContain("/dev/full")
  })
})

describe("decodeDownloadCommand", () => {
  const files = () => ({
    curlCfg: join(dir, "it's.curlcfg"), statsFile: join(dir, "stats"), errFile: join(dir, "err"), exitFile: join(dir, "exit"),
    script, localPath: out, statusFile: status,
  })
  function run(url: string, target = out) {
    const f = { ...files(), localPath: target }
    writeFileSync(f.curlCfg, [`url = "${url}"`, `output = "${DECODE_CURL_OUTPUT}"`, String.raw`write-out = "size_download=%{size_download}\n"`, "silent", "show-error", "fail"].join("\n"))
    spawnSync("bash", ["-c", decodeDownloadCommand(f)])
    return { exit: Number(readFileSync(f.exitFile, "utf8")), stats: readFileSync(f.statsFile, "utf8"), err: readFileSync(f.errFile, "utf8"), cfg: existsSync(f.curlCfg) }
  }

  it("streams curl into the decoder, keeps curl's figures apart and drops the session cookie file", () => {
    const stream = buildStream({ capacity: 10 * GRAIN, grains: [{ lba: 0, data: noise(1) }, { lba: 128, data: noise(2) }] })
    writeFileSync(join(dir, "src"), stream)
    const r = run(`file://${join(dir, "src")}`)
    expect(r).toEqual({ exit: 0, stats: `size_download=${stream.length}\n`, err: "", cfg: false })
    expect(readAt(GRAIN, GRAIN).equals(noise(2))).toBe(true)
  })

  it("reports curl's own exit code when the download fails", () => {
    const r = run(`file://${join(dir, "missing")}`)
    expect(r.exit).toBe(37)
    expect(r.err).toContain("curl: (37)")
  })

  it("reports the decoder, not curl's broken pipe, when the disk cannot be written", () => {
    writeFileSync(join(dir, "src"), buildStream({ capacity: 100 * GRAIN, grains: Array.from({ length: 60 }, (_, i) => ({ lba: i * 128, data: noise(i + 1) })) }))
    const r = run(`file://${join(dir, "src")}`, "/dev/full")
    expect(r.exit).toBe(DECODE_EXIT_BASE + 4)
    expect(r.err).toContain("/dev/full")
  })
})

describe("decodeFailureMessage", () => {
  it("explains the decoder's exit codes and leaves curl's alone", () => {
    expect(decodeFailureMessage(DECODE_EXIT_BASE + 2, "x")).toContain("incomplete")
    expect(decodeFailureMessage(DECODE_EXIT_BASE + 3, "bad grain")).toContain("bad grain")
    expect(decodeFailureMessage(DECODE_EXIT_BASE + 4, "No space left on device")).toMatch(/temporary storage.*No space left on device/)
    expect(decodeFailureMessage(DECODE_EXIT_BASE + 255, "")).toContain("(no message)")
    expect(decodeFailureMessage(22, "x")).toBeNull()
  })
})
