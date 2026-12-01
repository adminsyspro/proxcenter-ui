import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  downloadProxyPrefix,
  fetchNodeDownloadCommand,
  MINGW_SRVANY_RPM,
  NODE_DOWNLOAD_PROXY_URL_RE,
  type NodeDownload,
  normalizeNodeDownloadProxy,
  scriptReasons,
  VIRTIO_WIN_ISO,
  VIRTIO_WIN_PATH,
} from "./node-downloads"
import { COLD_NODE_DOWNLOADS, WARM_NODE_DOWNLOADS } from "./node-download-catalog"
import { OPENVDDK_KIT, OPENVDDK_KIT_URL } from "./warm/vddk-library"

describe("normalizeNodeDownloadProxy (ui#1486)", () => {
  it("has no proxy when the cluster declares none", () => {
    for (const raw of [undefined, null, "", "   ", 42]) expect(normalizeNodeDownloadProxy(raw)).toBeNull()
  })

  it("keeps a plain http:// proxy, without the trailing slash Proxmox allows", () => {
    expect(normalizeNodeDownloadProxy("http://10.42.0.239:3128/")).toEqual({ url: "http://10.42.0.239:3128", display: "http://10.42.0.239:3128" })
    expect(normalizeNodeDownloadProxy(" http://proxy.corp.example:8080 ")).toEqual({ url: "http://proxy.corp.example:8080", display: "http://proxy.corp.example:8080" })
  })

  it("always names the port: URL drops an explicit :80, and curl's default proxy port is 1080", () => {
    expect(normalizeNodeDownloadProxy("http://proxy.corp.example:80")?.url).toBe("http://proxy.corp.example:80")
    expect(normalizeNodeDownloadProxy("http://proxy.corp.example")).toEqual({ url: "http://proxy.corp.example:80", display: "http://proxy.corp.example:80" })
  })

  it("refuses what Proxmox itself refuses or the shell would read: other schemes, paths kept, odd hosts", () => {
    expect(normalizeNodeDownloadProxy("https://proxy:3128")).toBeNull()
    expect(normalizeNodeDownloadProxy("socks5://proxy:1080")).toBeNull()
    expect(normalizeNodeDownloadProxy("proxy:3128")).toBeNull()
    expect(normalizeNodeDownloadProxy("http://")).toBeNull()
    expect(normalizeNodeDownloadProxy("http://pro$xy:3128")).toBeNull()
    expect(normalizeNodeDownloadProxy("http://proxy:3128/a;b")).toEqual({ url: "http://proxy:3128", display: "http://proxy:3128" })
  })

  it("keeps an IPv6 literal", () => {
    expect(normalizeNodeDownloadProxy("http://[fd00::1]:3128")).toEqual({ url: "http://[fd00::1]:3128", display: "http://[fd00::1]:3128" })
  })

  it("re-encodes credentials so nothing in them reaches the shell, and never shows them", () => {
    const p = normalizeNodeDownloadProxy("http://dom%5Cuser:p%27a%24s%3Bs%20w%40rd%C3%A9!@proxy:8080")
    expect(p).toEqual({
      url: "http://dom%5Cuser:p%27a%24s%3Bs%20w%40rd%C3%A9%21@proxy:8080",
      display: "http://proxy:8080",
    })
    expect(normalizeNodeDownloadProxy("http://user@proxy:8080")?.url).toBe("http://user@proxy:8080")
    expect(normalizeNodeDownloadProxy("http://user:pw@proxy")?.url).toBe("http://user:pw@proxy:80")
    expect(normalizeNodeDownloadProxy("http://user:%E0%A4%A@proxy:8080")).toBeNull()
  })

  it("only ever yields the shell-safe shape the orchestrator accepts", () => {
    const samples = [
      "http://a:b@h:1", "http://h", "http://x:'; rm -rf / #@h:3", "http://u:`id`@h", "http://u:$(id)@h", "http://u:a b@h",
      "http://h:3128/path?q=1#f", "http://u:é@h", "http://[::1]:8",
    ]
    for (const raw of samples) {
      const p = normalizeNodeDownloadProxy(raw)
      if (p) expect(p.url).toMatch(NODE_DOWNLOAD_PROXY_URL_RE)
    }
  })
})

describe("downloadProxyPrefix", () => {
  it("is empty without a proxy, so the script is byte for byte the one sent before", () => {
    expect(downloadProxyPrefix(null)).toBe("")
    expect(downloadProxyPrefix(undefined)).toBe("")
  })

  it("exports the lower-case variables curl, wget and apt read, for this script only", () => {
    expect(downloadProxyPrefix({ url: "http://u:p@h:3128", display: "http://h:3128" })).toBe("export http_proxy=http://u:p@h:3128 https_proxy=http://u:p@h:3128; ")
  })

  it("refuses a value that did not come out of normalizeNodeDownloadProxy", () => {
    expect(downloadProxyPrefix({ url: "http://h; reboot", display: "x" })).toBe("")
  })

  it("sets the two variables the downloads read, and leaves any other one as it was", () => {
    const script = `${downloadProxyPrefix({ url: "http://10.0.0.1:3128", display: "" })}set -eo pipefail; echo "$http_proxy|$https_proxy|\${HTTP_PROXY:-none}"`
    const run = (env: Record<string, string>) => execFileSync("bash", ["-c", script], { env: { NODE_ENV: "test", PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } }).toString().trim()
    expect(run({})).toBe("http://10.0.0.1:3128|http://10.0.0.1:3128|none")
    expect(run({ HTTP_PROXY: "http://elsewhere:1", http_proxy: "http://old:1" })).toBe("http://10.0.0.1:3128|http://10.0.0.1:3128|http://elsewhere:1")
  })
})

describe("fetchNodeDownloadCommand", () => {
  const dirs: string[] = []
  const localCopies: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
    for (const f of localCopies.splice(0)) rmSync(f, { force: true })
  })

  /** A download whose local copy, when asked for, sits in /var/tmp under a unique name. */
  function fixture(content: string | null, sha256?: string): { d: NodeDownload; out: string } {
    const work = mkdtempSync(join(tmpdir(), "pxc-fetch-"))
    dirs.push(work)
    const file = `pxc-test-${randomUUID()}.bin`
    if (content !== null) {
      writeFileSync(`/var/tmp/${file}`, content)
      localCopies.push(`/var/tmp/${file}`)
    }
    // Port 9 (discard) refuses at once: the download fails without the network.
    return { d: { file, url: `http://127.0.0.1:9/${file}`, sha256, dest: "/root/" }, out: join(work, "out.bin") }
  }

  const run = (script: string) => spawnSync("bash", ["-c", script], { encoding: "utf8" })

  it("uses a local copy whose SHA-256 is the pinned one, without downloading", () => {
    const { d, out } = fixture("payload", createHash("sha256").update("payload").digest("hex"))
    const r = run(`set -eo pipefail; ${fetchNodeDownloadCommand(d, out)}; echo ok`)
    expect(r.stdout.trim()).toBe("ok")
    expect(readFileSync(out, "utf8")).toBe("payload")
  })

  it("refuses a local copy that does not match, with the reason, and stops a set -e script", () => {
    const { d, out } = fixture("tampered", "0".repeat(64))
    const r = run(`set -eo pipefail; ${fetchNodeDownloadCommand(d, out)}; echo reached`)
    expect(r.status).toBe(1)
    expect(r.stdout).not.toContain("reached")
    expect(r.stderr).toContain(`proxcenter: /var/tmp/${d.file} does not match the SHA-256 ProxCenter pins for ${d.file}`)
    // Nothing is left where the script would have used it.
    expect(() => readFileSync(out)).toThrow()
  })

  it("checks the copy it made, not the file it copied from", () => {
    const { d, out } = fixture("payload", createHash("sha256").update("payload").digest("hex"))
    const script = fetchNodeDownloadCommand(d, out)
    expect(script.indexOf(`cp "$S" ${out};`)).toBeLessThan(script.indexOf(`echo "${d.sha256}  "${out} | sha256sum`))
  })

  it("downloads when there is no copy, and names both remedies when that fails", () => {
    const { d, out } = fixture(null, "0".repeat(64))
    const r = run(`set -eo pipefail; ${fetchNodeDownloadCommand(d, out)}; echo reached`)
    expect(r.status).toBe(1)
    expect(r.stdout).not.toContain("reached")
    expect(r.stderr).toContain(`proxcenter: Could not download ${d.file} from ${d.url}.`)
    expect(r.stderr).toContain("declare its proxy in Datacenter > Options > HTTP proxy, or copy")
    expect(r.stderr).toContain(`copy ${d.file} to /root/ on the node`)
  })

  it("takes the else branch of an if instead of ending the script", () => {
    const { d, out } = fixture(null)
    const r = run(`set -eo pipefail; if ${fetchNodeDownloadCommand(d, `"${out}"`)}; then echo got; else echo warned; fi`)
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe("warned")
  })

  it("checks nothing when upstream pins nothing", () => {
    const { d, out } = fixture("iso")
    const r = run(`set -eo pipefail; ${fetchNodeDownloadCommand(d, out)}; echo ok`)
    expect(r.stdout.trim()).toBe("ok")
    expect(readFileSync(out, "utf8")).toBe("iso")
  })
})

describe("the files a preparation downloads", () => {
  it("pins every file it installs as root, and lists where each one goes", () => {
    for (const d of [...WARM_NODE_DOWNLOADS, ...COLD_NODE_DOWNLOADS]) {
      expect(d.url).toMatch(/^https:\/\//)
      expect(d.file).toMatch(/^[A-Za-z0-9._+-]+$/)
      if (d !== VIRTIO_WIN_ISO) expect(d.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(WARM_NODE_DOWNLOADS).toEqual([{ file: OPENVDDK_KIT.file, url: OPENVDDK_KIT_URL, sha256: OPENVDDK_KIT.sha256, dest: "/root/" }])
    expect(MINGW_SRVANY_RPM.url.endsWith(`/${MINGW_SRVANY_RPM.file}`)).toBe(true)
    expect(VIRTIO_WIN_ISO.dest).toBe(VIRTIO_WIN_PATH)
  })
})

describe("scriptReasons", () => {
  it("keeps the script's own reasons, once each, out of the apt noise", () => {
    const out = [
      "W: Target Packages (contrib) is configured multiple times",
      "proxcenter: Could not download a.rpm from https://x/a.rpm.",
      "curl: (7) Failed to connect",
      "  proxcenter: Could not download a.rpm from https://x/a.rpm.",
      "proxcenter: /root/b.tgz does not match the SHA-256 ProxCenter pins for b.tgz (00).",
    ].join("\n")
    expect(scriptReasons(out)).toEqual([
      "Could not download a.rpm from https://x/a.rpm.",
      "/root/b.tgz does not match the SHA-256 ProxCenter pins for b.tgz (00).",
    ])
    expect(scriptReasons("Reading package lists...")).toEqual([])
  })
})
