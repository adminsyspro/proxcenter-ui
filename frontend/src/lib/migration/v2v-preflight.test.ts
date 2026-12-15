import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/ssh/exec", async (importActual) => ({ ...(await importActual<typeof import("@/lib/ssh/exec")>()), executeSSH: vi.fn() }))
vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: vi.fn(async () => ({ id: "c1", baseUrl: "https://10.42.0.101:8006" })) }))
vi.mock("@/lib/ssh/node-endpoint", () => ({ resolveNodeSshEndpoint: vi.fn(async () => "10.42.0.103") }))
// The Proxmox HTTP proxy of the cluster (ui#1486): none unless a test sets one.
const proxyRead = vi.fn(async (_id: string): Promise<{ url: string; display: string } | null> => null)
vi.mock("./node-download-proxy", () => ({ readNodeDownloadProxy: (id: string) => proxyRead(id) }))

import { executeSSH, shellEscape } from "@/lib/ssh/exec"
import { installV2vPackages, installVirtV2vBackport, runV2vPreflight, startVirtioWinDownload } from "./v2v-preflight"
import { fetchNodeDownloadCommand, MINGW_SRVANY_RPM } from "./node-downloads"
import { virtV2vBackportInstallCommand, virtV2vBackportInstallScript } from "./virt-v2v-backport"
import { virtV2vSupportCommand } from "./warm/guest-conversion"

const ssh = vi.mocked(executeSSH)

/** A node with virt-v2v 2.6.0 from Debian: everything installed, Windows Server 2025 unknown, the backport applies. */
function stockNode(support = "v2v-version=2.6.0\nv2v-probed\nv2v-backport\n") {
  ssh.mockImplementation(async (_conn: string, _ip: string, cmd: string) => {
    if (cmd === `${virtV2vSupportCommand()}; true`) return { success: true, output: support }
    if (cmd.startsWith("df -B1 /tmp")) return { success: true, output: "50000000000" }
    if (cmd.startsWith("df -B1 --output")) return { success: true, output: "" }
    if (cmd.startsWith("which")) return { success: true, output: "/usr/bin/x" }
    return { success: true, output: "yes" }
  })
}

describe("runV2vPreflight: virt-v2v support (#1173)", () => {
  beforeEach(() => { ssh.mockReset() })

  it("reports what the node's virt-v2v knows and whether the backport applies, read-only", async () => {
    stockNode()
    const r = await runV2vPreflight("c1", "pve3", 1)
    expect(r.virtV2v).toEqual({ version: "2.6.0", knows: [], backport: true })
    const call = ssh.mock.calls.find(c => c[2] === `${virtV2vSupportCommand()}; true`)
    expect(call?.[4]).toEqual({ op: "migration.v2v", readOnly: true })
  })

  it("leaves it out when virt-v2v is missing: the checklist installs it first", async () => {
    stockNode()
    const base = ssh.getMockImplementation()!
    ssh.mockImplementation(async (conn: string, ip: string, cmd: string, ...rest: any[]) => cmd === "which virt-v2v" ? { success: true, output: "" } : base(conn, ip, cmd, rest[0], rest[1]))
    const r = await runV2vPreflight("c1", "pve3", 1)
    expect(r.virtV2vInstalled).toBe(false)
    expect(r).not.toHaveProperty("virtV2v")
    expect(ssh.mock.calls.some(c => c[2] === `${virtV2vSupportCommand()}; true`)).toBe(false)
  })

  it("probes after the other checks, not alongside them: a twelfth connection at once is dropped by sshd's MaxStartups (lab)", async () => {
    let running = 0
    let peak = 0
    stockNode()
    const base = ssh.getMockImplementation()!
    ssh.mockImplementation(async (...args: any[]) => {
      running++
      peak = Math.max(peak, running)
      await new Promise(r => setTimeout(r, 5))
      try { return await (base as any)(...args) } finally { running-- }
    })
    const r = await runV2vPreflight("c1", "pve3", 1)
    expect(r.virtV2v).toEqual({ version: "2.6.0", knows: [], backport: true })
    expect(peak).toBe(11)
  })
})

describe("runV2vPreflight: Hyper-V disk suggestion (#1255)", () => {
  const SHARE = ["/mnt/hyperv/OtherVM/other-data.vhdx", "/mnt/hyperv/TestVM01/disk01.vhdx"]

  /** A share holding two VMs' disks, none named after TestVM01 unless `named` lists some. */
  function shareNode(named: string[] = []) {
    stockNode()
    const base = ssh.getMockImplementation()!
    ssh.mockImplementation(async (conn: string, ip: any, cmd: string, ...rest: any[]) => {
      if (cmd.startsWith("find /mnt/hyperv -iname \"*TestVM01*\"")) return { success: true, output: named.join("\n") }
      if (cmd.startsWith("find /mnt/hyperv")) return { success: true, output: SHARE.join("\n") }
      return base(conn, ip, cmd, rest[0], rest[1])
    })
  }

  beforeEach(() => { ssh.mockReset() })

  it("suggests nothing when no file carries the VM name, instead of every disk on the share", async () => {
    shareNode()
    const r = await runV2vPreflight("c1", "pve3", 1, "TestVM01", "hyperv")
    expect(r.detectedDisks).toBeUndefined()
    expect(ssh.mock.calls.filter(c => c[2].startsWith("find /mnt/hyperv"))).toHaveLength(1)
  })

  it("suggests the files named after the VM", async () => {
    shareNode(["/mnt/hyperv/TestVM01/TestVM01.vhdx"])
    const r = await runV2vPreflight("c1", "pve3", 1, "TestVM01", "hyperv")
    expect(r.detectedDisks).toEqual(["/mnt/hyperv/TestVM01/TestVM01.vhdx"])
  })
})

describe("installing the backport", () => {
  beforeEach(() => {
    ssh.mockReset()
    ssh.mockResolvedValue({ success: true, output: "" })
  })

  it("comes with the package bundle, after everything else and as a warning only", async () => {
    await installV2vPackages("c1", "pve3")
    const cmd = String(ssh.mock.calls[0][2])
    expect(cmd.startsWith("bash -c ")).toBe(true)
    expect(cmd.endsWith(`echo installed; ${virtV2vBackportInstallScript()}`.replaceAll("'", String.raw`'\''`) + "'")).toBe(true)
  })

  it("runs on its own from the dialog, with a budget for the download", async () => {
    await installVirtV2vBackport("c1", "pve3")
    expect(ssh).toHaveBeenCalledWith("c1", "10.42.0.103", `bash -c ${shellEscape(virtV2vBackportInstallCommand())}`, 10 * 60 * 1000, { op: "migration.v2v" })
  })
})

describe("downloads of a node without direct Internet access (ui#1486)", () => {
  const PROXY = { url: "http://u:p@10.42.0.239:3128", display: "http://10.42.0.239:3128" }
  const EXPORT = "export http_proxy=http://u:p@10.42.0.239:3128 https_proxy=http://u:p@10.42.0.239:3128; "
  // The prefix the orchestrator relays the install under (ssh_allowlist.go).
  const RELAYED = "bash -c 'set -eo pipefail; apt-get update -qq || true; apt-get install -y virt-v2v "

  beforeEach(() => {
    ssh.mockReset()
    ssh.mockResolvedValue({ success: true, output: "" })
    proxyRead.mockReset()
  })

  it("sends the install unchanged when the cluster declares no proxy", async () => {
    proxyRead.mockResolvedValue(null)
    await installV2vPackages("c1", "pve3")
    expect(proxyRead).toHaveBeenCalledWith("c1")
    expect(String(ssh.mock.calls[0][2]).startsWith(RELAYED)).toBe(true)
  })

  it("puts the proxy in front of the whole install, apt included, as variables of that script", async () => {
    proxyRead.mockResolvedValue(PROXY)
    await installV2vPackages("c1", "pve3")
    const cmd = String(ssh.mock.calls[0][2])
    expect(cmd.startsWith(`bash -c '${EXPORT}set -eo pipefail; apt-get update -qq || true; apt-get install -y virt-v2v `)).toBe(true)
    expect(cmd.replace(EXPORT, "").startsWith(RELAYED)).toBe(true)
  })

  it("takes rhsrvany from a checked copy in /root/ before downloading it", async () => {
    proxyRead.mockResolvedValue(null)
    await installV2vPackages("c1", "pve3")
    const inner = String(ssh.mock.calls[0][2]).slice("bash -c '".length, -1).replaceAll(String.raw`'\''`, "'")
    const fetch = inner.indexOf(fetchNodeDownloadCommand(MINGW_SRVANY_RPM, "srvany.rpm"))
    expect(fetch).toBeGreaterThan(0)
    expect(inner.indexOf("rpm2cpio srvany.rpm")).toBeGreaterThan(fetch)
    expect(inner).not.toContain("wget -nd")
  })

  it("proxies the Windows Server 2025 package on its own as well", async () => {
    proxyRead.mockResolvedValue(PROXY)
    await installVirtV2vBackport("c1", "pve3")
    expect(ssh).toHaveBeenCalledWith("c1", "10.42.0.103", `bash -c ${shellEscape(EXPORT + virtV2vBackportInstallCommand())}`, 10 * 60 * 1000, { op: "migration.v2v" })
  })

  it("proxies the virtio-win download inside its background shell, keeping the command the orchestrator relays", async () => {
    proxyRead.mockResolvedValue(PROXY)
    await startVirtioWinDownload("c1", "pve3")
    const cmd = String(ssh.mock.calls[0][2])
    expect(cmd.startsWith("rm -f /tmp/.virtio-win-download.exit /usr/share/virtio-win/virtio-win.iso && ")).toBe(true)
    expect(cmd).toContain(`nohup bash -c "${EXPORT}curl -fL -o /usr/share/virtio-win/virtio-win.iso https://fedorapeople.org/`)
    // A failed download leaves no partial ISO the preflight would take for the drivers.
    expect(cmd).toContain(String.raw`virtio-win.iso; rc=\$?; [ \$rc -eq 0 ] || rm -f /usr/share/virtio-win/virtio-win.iso; echo \$rc > /tmp/.virtio-win-download.exit"`)
    proxyRead.mockResolvedValue(null)
    await startVirtioWinDownload("c1", "pve3")
    expect(String(ssh.mock.calls[1][2])).toContain('nohup bash -c "curl -fL -o /usr/share/virtio-win/virtio-win.iso ')
  })
})
