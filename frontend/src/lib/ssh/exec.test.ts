import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"

// Mock the ssh2 Client so executeSSHDirect can be driven end-to-end without a
// real network/host. A tiny event-emitter stands in for both the connection and
// its exec stream; tests emit data/close/error to exercise every settle path.
const h = vi.hoisted(() => {
  type Handler = (...a: any[]) => void
  class Emitter {
    private m = new Map<string, Handler[]>()
    on(e: string, fn: Handler) { const l = this.m.get(e) ?? []; l.push(fn); this.m.set(e, l); return this }
    emit(e: string, ...a: any[]) { for (const fn of this.m.get(e) ?? []) fn(...a) }
  }
  class FakeStream extends Emitter { stderr = new Emitter() }
  const clients: any[] = []
  const state = { failExec: false }
  class Client extends Emitter {
    _stream: FakeStream | null = null
    _cfg: any = null
    exec(_cmd: string, cb: (e: Error | null, s?: FakeStream) => void) {
      if (state.failExec) { queueMicrotask(() => cb(new Error("exec denied"))); return }
      this._stream = new FakeStream()
      queueMicrotask(() => cb(null, this._stream!))
    }
    connect(cfg: any) { this._cfg = cfg; clients.push(this); queueMicrotask(() => this.emit("ready")) }
    end() {}
  }
  return { clients, state, Client, FakeStream }
})
vi.mock("ssh2", () => ({ Client: h.Client }))

// The verifier itself is exercised in host-key-store.test.ts (and it would pull
// Prisma in here). What matters on this side is the callback executeSSHDirect
// hands it: ssh2 turns a rejected host key into a bare handshake error, so
// without that callback the caller never learns the real reason (#979).
const hk = vi.hoisted(() => ({
  onRefusal: undefined as undefined | ((refusal: any, message: string) => void),
  algorithms: ["ssh-ed25519"] as string[],
}))
vi.mock("@/lib/ssh/host-key-store", () => ({
  makeHostVerifier: (_host: string, _port: number, onRefusal?: (refusal: any, message: string) => void) => {
    hk.onRefusal = onRefusal
    return () => {}
  },
  hostKeyAlgorithms: async () => hk.algorithms,
}))

// executeSSH reads the connection's SSH settings; a password connection with
// sudo off keeps the command unchanged so the tests can compare it verbatim.
const conn = vi.hoisted(() => ({ account: { sshUser: "root", sshUseSudo: false } }))
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    connection: {
      findUnique: async () => ({
        sshEnabled: true, sshPort: 22, sshAuthMethod: "password",
        sshKeyEnc: null, sshPassEnc: "enc", ...conn.account,
      }),
    },
  },
}))
vi.mock("@/lib/crypto/secret", () => ({ decryptSecret: () => "pw" }))

// The license guard asks whether the connection is outside the license
// (roadmap#58). The answer is scripted here, the error class stays real.
// Whether an orchestrator is configured: Community has none (ui#1559).
const orch = vi.hoisted(() => ({ configured: true }))
vi.mock("@/lib/orchestrator/url", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/orchestrator/url")>()),
  hasOrchestrator: () => orch.configured,
}))

const lic = vi.hoisted(() => ({ excluded: vi.fn(async (_id: string) => false) }))
vi.mock("@/lib/license/exclusions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/license/exclusions")>()),
  isConnectionLicenseExcluded: lic.excluded,
}))

// A refusal of the barrier goes to the audit log.
const bar = vi.hoisted(() => ({ audit: vi.fn(async (_e: any) => "id") }))
vi.mock("@/lib/audit", () => ({ audit: bar.audit }))

import {
  buildConnectConfig, isOrchestratorTimeoutError, isOrchestratorNotReachedError, createInactivityTimer, clampTimerMs, MAX_TIMER_MS,
  executeSSH, executeSSHDirect,
} from "./exec"
import { PveLicenseExcludedError } from "@/lib/license/exclusions"

const flush = () => new Promise<void>((r) => setTimeout(r, 0))

describe("buildConnectConfig", () => {
  it("always enables SSH keepalive so a long idle copy's channel is kept alive and a dead link is detected (#445)", () => {
    const cfg = buildConnectConfig({ host: "10.0.0.1", port: 22, user: "root" })
    expect(typeof cfg.keepaliveInterval).toBe("number")
    expect(cfg.keepaliveInterval as number).toBeGreaterThan(0)
    expect(cfg.keepaliveCountMax as number).toBeGreaterThan(0)
    expect(cfg.host).toBe("10.0.0.1")
    expect(cfg.port).toBe(22)
    expect(cfg.username).toBe("root")
    expect(typeof cfg.hostVerifier).toBe("function")
  })

  it("uses the private key (and passphrase) when a key is provided", () => {
    const cfg = buildConnectConfig({ host: "h", port: 22, user: "root", key: "KEY", passphrase: "PP" })
    expect(cfg.privateKey).toBe("KEY")
    expect(cfg.passphrase).toBe("PP")
    expect(cfg.password).toBeUndefined()
  })

  it("uses the password (and enables keyboard-interactive) when only a password is provided", () => {
    const cfg = buildConnectConfig({ host: "h", port: 22, user: "root", password: "PW" })
    expect(cfg.password).toBe("PW")
    expect(cfg.tryKeyboard).toBe(true)
    expect(cfg.privateKey).toBeUndefined()
  })
})

describe("isOrchestratorTimeoutError", () => {
  it("treats AbortSignal.timeout aborts (TimeoutError/AbortError) as a timeout, so we never silently re-run the command over ssh2 (#445)", () => {
    expect(isOrchestratorTimeoutError({ name: "TimeoutError" })).toBe(true)
    expect(isOrchestratorTimeoutError({ name: "AbortError" })).toBe(true)
  })

  it("treats a genuine connection failure as NOT a timeout (so we DO fall back to ssh2)", () => {
    expect(isOrchestratorTimeoutError({ name: "TypeError", message: "fetch failed" })).toBe(false)
    expect(isOrchestratorTimeoutError(new Error("ECONNREFUSED"))).toBe(false)
    expect(isOrchestratorTimeoutError(null)).toBe(false)
    expect(isOrchestratorTimeoutError(undefined)).toBe(false)
  })
})

describe("createInactivityTimer", () => {
  afterEach(() => vi.useRealTimers())

  it("fires once after the interval elapses with no activity", () => {
    vi.useFakeTimers()
    const onFire = vi.fn()
    createInactivityTimer(1000, onFire)
    vi.advanceTimersByTime(999)
    expect(onFire).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onFire).toHaveBeenCalledTimes(1)
  })

  it("bump() resets the countdown so a steadily-progressing copy never fires", () => {
    vi.useFakeTimers()
    const onFire = vi.fn()
    const t = createInactivityTimer(1000, onFire)
    vi.advanceTimersByTime(900); t.bump()
    vi.advanceTimersByTime(900); t.bump()
    vi.advanceTimersByTime(900)
    expect(onFire).not.toHaveBeenCalled()
    vi.advanceTimersByTime(100)
    expect(onFire).toHaveBeenCalledTimes(1)
  })

  it("clear() cancels the timer", () => {
    vi.useFakeTimers()
    const onFire = vi.fn()
    const t = createInactivityTimer(1000, onFire)
    vi.advanceTimersByTime(500); t.clear()
    vi.advanceTimersByTime(5000)
    expect(onFire).not.toHaveBeenCalled()
  })
})

describe("clampTimerMs", () => {
  it("leaves a budget a timer can hold and caps a longer one at the timer limit", () => {
    expect(clampTimerMs(30_000)).toBe(30_000)
    expect(clampTimerMs(MAX_TIMER_MS)).toBe(MAX_TIMER_MS)
    expect(clampTimerMs(3_188_928_000)).toBe(2_147_483_647)
  })
})

describe("executeSSHDirect (ssh2 wiring)", () => {
  afterEach(() => { h.clients.length = 0; h.state.failExec = false })

  it("applies keepalive to the connect config and resolves success with trimmed output, streaming chunks to onData", async () => {
    const chunks: string[] = []
    const p = executeSSHDirect({ op: "migration.common", host: "10.0.0.9", port: 22, user: "root", password: "pw", command: "dd …", onData: (c) => chunks.push(c) })
    await flush()
    const c = h.clients.at(-1)!
    expect((c._cfg.keepaliveInterval as number)).toBeGreaterThan(0)
    expect((c._cfg.keepaliveCountMax as number)).toBeGreaterThan(0)
    c._stream!.emit("data", Buffer.from("1073741824 bytes copied, 10 s, 107 MB/s\n"))
    c._stream!.stderr.emit("data", Buffer.from("  "))
    c._stream!.emit("close", 0)
    const r = await p
    expect(r.success).toBe(true)
    expect(r.output).toContain("1073741824 bytes")
    expect(chunks.join("")).toContain("1073741824 bytes")
  })

  // ssh2 closes with a null code when a signal killed the command: a dd killed
  // by a node shutting down used to count as a finished copy.
  it("reports a command killed by a signal as a failure, with the signal and its output", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", password: "pw", command: "x" })
    await flush()
    const c = h.clients.at(-1)!
    c._stream!.emit("data", Buffer.from("half done"))
    c._stream!.emit("close", null, "SIGTERM", false, "")
    await expect(p).resolves.toEqual({ success: false, output: "half done", error: "Killed by signal SIGTERM" })
  })

  it("reports a non-zero exit as failure while preserving stdout (2>&1 diagnostics)", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", password: "pw", command: "x" })
    await flush()
    const c = h.clients.at(-1)!
    c._stream!.emit("data", Buffer.from("No space left on device"))
    c._stream!.emit("close", 1)
    const r = await p
    expect(r.success).toBe(false)
    expect(r.error).toContain("Exit code 1")
    expect(r.output).toContain("No space left on device")
  })

  it("fails fast with an inactivity error when output stops, instead of hanging to the absolute cap (#445)", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", password: "pw", command: "x", timeoutMs: 60_000, inactivityMs: 120 })
    await flush()
    const r = await p
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/inactivity/i)
  })

  it("holds a budget past the 32-bit timer limit instead of cutting the command off at once (3 TiB copy)", async () => {
    const warn = vi.spyOn(process, "emitWarning")
    // applyTimeoutMs(3 TiB): 12 h plus one second per MiB.
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", password: "pw", command: "dd …", timeoutMs: 3_188_928_000, inactivityMs: 3_188_928_000 })
    await flush()
    await new Promise(r => setTimeout(r, 30))
    const c = h.clients.at(-1)!
    c._stream!.emit("data", Buffer.from("copied"))
    c._stream!.emit("close", 0)
    await expect(p).resolves.toMatchObject({ success: true, output: "copied" })
    expect(warn.mock.calls.some(a => String(a[0]).includes("32-bit"))).toBe(false)
    warn.mockRestore()
  })

  it("replaces ssh2's opaque handshake error with the host-key refusal and hands the key over", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", key: "KEY", command: "x" })
    await flush()
    const refusal = { endpoint: "h:22", keyType: "ssh-ed25519", fingerprint: "SHA256:abc", state: "unconfirmed" }
    const message = "SSH host key of h:22 is not confirmed: it presented ssh-ed25519 SHA256:abc."
    hk.onRefusal!(refusal, message)
    h.clients.at(-1)!.emit("error", new Error("Handshake failed"))
    await expect(p).resolves.toEqual({ success: false, error: message, hostKey: refusal })
  })

  it("offers only the host key algorithms of the trusted keys", async () => {
    hk.algorithms = ["ecdsa-sha2-nistp256"]
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", key: "KEY", command: "x" })
    await flush()
    expect((h.clients.at(-1)!._cfg.algorithms as any).serverHostKey).toEqual(["ecdsa-sha2-nistp256"])
    h.clients.at(-1)!.emit("error", new Error("x"))
    await p
    hk.algorithms = ["ssh-ed25519"]
  })

  it("resolves with the error when ssh2 emits a connection error", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", key: "K", command: "x" })
    await flush()
    h.clients.at(-1)!.emit("error", new Error("ECONNRESET"))
    const r = await p
    expect(r.success).toBe(false)
    expect(r.error).toContain("ECONNRESET")
  })

  it("falls back to the absolute cap when neither close nor inactivity fires", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", password: "pw", command: "x", timeoutMs: 100 })
    await flush()
    // never emit data or close → only the absolute cap can settle it
    const r = await p
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/SSH connection timeout/i)
  })

  it("resolves with the exec error when the channel cannot be opened", async () => {
    h.state.failExec = true
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", password: "pw", command: "x" })
    await flush()
    const r = await p
    expect(r.success).toBe(false)
    expect(r.error).toContain("exec denied")
  })

  it("answers keyboard-interactive auth with the password (ESXi-style hosts)", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", password: "sekret", command: "x" })
    await flush()
    const c = h.clients.at(-1)!
    const answer = vi.fn()
    c.emit("keyboard-interactive", "n", "i", "l", [{ prompt: "Password:" }], answer)
    expect(answer).toHaveBeenCalledWith(["sekret"])
    c._stream!.emit("close", 0)
    await p
  })

  it("answers keyboard-interactive with no responses when there is no password", async () => {
    const p = executeSSHDirect({ op: "migration.common", host: "h", port: 22, user: "root", key: "KEY", command: "x" })
    await flush()
    const c = h.clients.at(-1)!
    const answer = vi.fn()
    c.emit("keyboard-interactive", "n", "i", "l", [{ prompt: "Password:" }], answer)
    expect(answer).toHaveBeenCalledWith([])
    c._stream!.emit("close", 0)
    await p
  })
})

describe("isOrchestratorNotReachedError", () => {
  const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) })

  it("treats a refused or unresolvable orchestrator as never reached, so falling back to ssh2 is safe", () => {
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]) {
      expect(isOrchestratorNotReachedError(fetchFailed(code))).toBe(true)
    }
  })

  it("treats a lost response as possibly running, so the command is never started twice (#1076)", () => {
    expect(isOrchestratorNotReachedError(fetchFailed("UND_ERR_HEADERS_TIMEOUT"))).toBe(false)
    expect(isOrchestratorNotReachedError(fetchFailed("UND_ERR_SOCKET"))).toBe(false)
    expect(isOrchestratorNotReachedError(fetchFailed("ECONNRESET"))).toBe(false)
    expect(isOrchestratorNotReachedError(new TypeError("fetch failed"))).toBe(false)
    expect(isOrchestratorNotReachedError(null)).toBe(false)
  })
})

describe("executeSSH (orchestrator first, ssh2 fallback)", () => {
  const fetchMock = vi.fn()
  const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) })

  afterEach(() => { fetchMock.mockReset(); vi.unstubAllGlobals(); h.clients.length = 0 })

  const stub = () => vi.stubGlobal("fetch", fetchMock)

  it("returns the orchestrator's answer when it responds", async () => {
    stub()
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, output: "ok" }), { status: 200 }))
    await expect(executeSSH("c1", "10.0.0.9", "uptime", undefined, { op: "migration.common" })).resolves.toEqual({ success: true, output: "ok", error: undefined })
    expect(h.clients).toHaveLength(0)
  })

  it("does not start the command again over ssh2 when the response is lost after the request went out (#1076)", async () => {
    stub()
    fetchMock.mockRejectedValue(fetchFailed("UND_ERR_HEADERS_TIMEOUT"))
    const r = await executeSSH("c1", "10.0.0.9", "dd if=/dev/nbd0 of=/dev/vg/vm-1-disk-0", 60_000, { op: "migration.common" })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/may still be running/)
    expect(h.clients).toHaveLength(0)
  })

  it("falls back to ssh2 when the orchestrator was never reached", async () => {
    stub()
    fetchMock.mockRejectedValue(fetchFailed("ECONNREFUSED"))
    const p = executeSSH("c1", "10.0.0.9", "uptime", undefined, { op: "migration.common" })
    await flush(); await flush()
    const c = h.clients.at(-1)!
    c._stream!.emit("data", Buffer.from("up 3 days"))
    c._stream!.emit("close", 0)
    await expect(p).resolves.toMatchObject({ success: true, output: "up 3 days" })
  })

  // ui#1559: without an orchestrator (Community) there is nobody to ask, so
  // the command goes over ssh2 without a call that can only fail.
  it("sends the command straight to ssh2 when no orchestrator is configured", async () => {
    stub()
    orch.configured = false
    try {
      const p = executeSSH("c1", "10.0.0.9", "hostname -s", 30_000, { op: "connection.test", readOnly: true, asAccount: true })
      await flush(); await flush()
      expect(fetchMock).not.toHaveBeenCalled()
      const c = h.clients.at(-1)!
      c._stream!.emit("data", Buffer.from("pve1"))
      c._stream!.emit("close", 0)
      await expect(p).resolves.toMatchObject({ success: true, output: "pve1" })
    } finally {
      orch.configured = true
    }
  })

  it("sends a streaming call straight to ssh2, since the orchestrator answers only once at the end", async () => {
    stub()
    const chunks: string[] = []
    const p = executeSSH("c1", "10.0.0.9", "dd status=progress", 60_000, { op: "migration.common", inactivityMs: 30_000, onData: (x) => chunks.push(x) })
    await flush(); await flush()
    expect(fetchMock).not.toHaveBeenCalled()
    const c = h.clients.at(-1)!
    c._stream!.emit("data", Buffer.from("1 GB copied"))
    c._stream!.emit("close", 0)
    await expect(p).resolves.toMatchObject({ success: true })
    expect(chunks).toEqual(["1 GB copied"])
  })
})

// A non-root account with sudo: only a full grant (the migrations profile)
// satisfies the `sudo sh -c` wrapping, so a catalog operation must not get it.
describe("executeSSH on a restricted sudo account", () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    conn.account = { sshUser: "proxcenter", sshUseSudo: true }
    vi.stubGlobal("fetch", fetchMock)
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, output: "/usr/bin/sshfs" }), { status: 200 }))
  })
  afterEach(() => {
    conn.account = { sshUser: "root", sshUseSudo: false }
    fetchMock.mockReset()
    vi.unstubAllGlobals()
  })

  const sent = () => JSON.parse(fetchMock.mock.calls[0][1].body).command

  it("runs an unmarked catalog command as the account", async () => {
    await executeSSH("c1", "10.0.0.9", "which sshfs", undefined, { op: "node.tool-check", readOnly: true })
    expect(sent()).toBe("which sshfs")
  })

  it("keeps the sudo sh -c wrapping for a migration command", async () => {
    await executeSSH("c1", "10.0.0.9", "uptime", undefined, { op: "migration.common" })
    expect(sent()).toBe("sudo sh -c 'uptime'")
  })
})

describe("executeSSH on a connection outside the license (roadmap#58)", () => {
  /**
   * Such a connection is read-only for ProxCenter: a shell command reaches it
   * only when its caller vouches that it only reads. The refusal is decided
   * before any credential is read, so neither the orchestrator nor ssh2 ever
   * sees the command.
   */
  const fetchMock = vi.fn()

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock)
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, output: "ok" }), { status: 200 }))
  })

  afterEach(() => {
    fetchMock.mockReset()
    vi.unstubAllGlobals()
    h.clients.length = 0
    lic.excluded.mockReset().mockResolvedValue(false)
  })

  it("refuses a command before any orchestrator or ssh2 call", async () => {
    lic.excluded.mockResolvedValue(true)
    const err = await executeSSH("excluded-1", "10.0.0.9", "qm unlock 100", undefined, { op: "guest.unlock" }).then(() => null, (e: unknown) => e) as PveLicenseExcludedError
    expect(err).toBeInstanceOf(PveLicenseExcludedError)
    expect(err.statusCode).toBe(403)
    expect(err.code).toBe("CONNECTION_LICENSE_EXCLUDED")
    expect(err.connectionId).toBe("excluded-1")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.clients).toHaveLength(0)
  })

  it("refuses a streaming command too, which would otherwise go straight to ssh2", async () => {
    lic.excluded.mockResolvedValue(true)
    await expect(executeSSH("excluded-1", "10.0.0.9", "dd status=progress", 60_000, { op: "migration.common", onData: () => {} }))
      .rejects.toBeInstanceOf(PveLicenseExcludedError)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.clients).toHaveLength(0)
  })

  it("lets a command through when its caller vouches that it only reads", async () => {
    lic.excluded.mockResolvedValue(true)
    await expect(executeSSH("excluded-1", "10.0.0.9", "which sshfs", 30_000, { op: "node.tool-check", readOnly: true }))
      .resolves.toEqual({ success: true, output: "ok", error: undefined })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("refuses a claimed read whose catalog shape is not marked read-only, before any call", async () => {
    // The orchestrator judges reads by the catalog flag: a claim it would
    // refuse is refused here, with the license message.
    lic.excluded.mockResolvedValue(true)
    await expect(executeSSH("excluded-1", "10.0.0.9", "hostname -s", 30_000, { op: "connection.test", readOnly: true }))
      .rejects.toBeInstanceOf(PveLicenseExcludedError)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.clients).toHaveLength(0)
  })

  it("says the license refused a read the orchestrator does not count as one, not that the catalogs differ", async () => {
    // An older orchestrator, without the read-only flags of the catalog.
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: false, error: "cluster lab: excluded from the license", code: "CONNECTION_LICENSE_EXCLUDED" }), { status: 403 }))
    await expect(executeSSH("conn-1", "10.0.0.9", "which sshfs", undefined, { op: "node.tool-check", readOnly: true }))
      .resolves.toEqual({ success: false, error: "cluster lab: excluded from the license" })
    expect(h.clients).toHaveLength(0)
  })

  it("names the connection to the orchestrator, which keeps its own exclusion guard", async () => {
    await executeSSH("conn-1", "10.0.0.9", "qm unlock 100", undefined, { op: "guest.unlock" })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).connectionId).toBe("conn-1")
  })

  it("never re-runs a write over ssh2 when the orchestrator refuses it for the license", async () => {
    // The frontend lookup can lag (30 s cache, fail-open on a database error):
    // the orchestrator's refusal then has the last word, it is not a whitelist miss.
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: false, error: "excluded", code: "CONNECTION_LICENSE_EXCLUDED" }), { status: 403 }))
    await expect(executeSSH("conn-1", "10.0.0.9", "qm unlock 100", undefined, { op: "guest.unlock" })).rejects.toBeInstanceOf(PveLicenseExcludedError)
    expect(h.clients).toHaveLength(0)
  })

  it("lets every command through to a connection inside the license", async () => {
    await expect(executeSSH("licensed-1", "10.0.0.9", "qm unlock 100", undefined, { op: "guest.unlock" }))
      .resolves.toEqual({ success: true, output: "ok", error: undefined })
    expect(lic.excluded).toHaveBeenCalledWith("licensed-1")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("the SSH command barrier on every path (roadmap#107)", () => {
  const fetchMock = vi.fn()

  beforeEach(() => { bar.audit.mockClear(); vi.stubGlobal("fetch", fetchMock) })
  afterEach(() => { fetchMock.mockReset(); vi.unstubAllGlobals(); h.clients.length = 0; orch.configured = true })

  const refused = { success: false, code: "SSH_COMMAND_REFUSED" }

  it("refuses a command without an operation before any orchestrator or ssh2 call, and records it", async () => {
    const r = await executeSSH("c1", "10.0.0.9", "id", undefined, {} as any)
    expect(r).toMatchObject(refused)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.clients).toHaveLength(0)
    expect(bar.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "ssh_command_refused", category: "security", resourceId: "c1",
      details: expect.objectContaining({ operation: null, reason: "no-operation", host: "10.0.0.9" }),
    }))
    // Nothing derived from the command is kept, not even a hash: it may carry a password.
    expect(JSON.stringify(bar.audit.mock.calls[0][0])).not.toContain("\"id\"")
    expect(Object.keys(bar.audit.mock.calls[0][0].details).sort()).toEqual(["host", "length", "operation", "reason"])
  })

  it("refuses a command that is not a shape of its operation", async () => {
    const r = await executeSSH("c1", "10.0.0.9", "qm unlock 100; reboot", undefined, { op: "guest.unlock" })
    expect(r).toMatchObject(refused)
    expect(r.error).toMatch(/guest\.unlock/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("refuses on the ssh2 path too: a stream, stdin, Community without orchestrator, executeSSHDirect", async () => {
    await expect(executeSSH("c1", "h", "id", 60_000, { op: "node.sensors", onData: () => {} })).resolves.toMatchObject(refused)
    await expect(executeSSH("c1", "h", "id", 60_000, { op: "node.sensors", stdin: "x" })).resolves.toMatchObject(refused)
    orch.configured = false
    await expect(executeSSH("c1", "h", "id", undefined, { op: "node.sensors" })).resolves.toMatchObject(refused)
    await expect(executeSSHDirect({ op: "connection.test", host: "h", port: 22, user: "root", password: "pw", command: "hostname; id" })).resolves.toMatchObject(refused)
    expect(h.clients).toHaveLength(0)
  })

  it("does not run over ssh2 a command of the catalog the orchestrator refused", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Command not allowed." }), { status: 403 }))
    const r = await executeSSH("c1", "10.0.0.9", "qm unlock 100", undefined, { op: "guest.unlock" })
    expect(r).toMatchObject(refused)
    expect(r.error).toMatch(/two catalogs differ/)
    expect(h.clients).toHaveLength(0)
  })

  it("names the operation to the orchestrator", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, output: "" }), { status: 200 }))
    await executeSSH("c1", "10.0.0.9", "qm unlock 100", undefined, { op: "guest.unlock" })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ op: "guest.unlock", command: "qm unlock 100" })
  })

  it("still runs a transitional migration command over ssh2 when the orchestrator refused it", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Command not allowed." }), { status: 403 }))
    const p = executeSSH("c1", "10.0.0.9", "cat > '/tmp/x' << 'EOF'", undefined, { op: "migration.vmware" })
    await flush(); await flush(); await flush()
    const c = h.clients.at(-1)!
    c._stream!.emit("close", 0)
    await expect(p).resolves.toMatchObject({ success: true })
  })
})
