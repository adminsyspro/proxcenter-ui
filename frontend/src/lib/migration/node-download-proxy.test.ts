import { beforeEach, describe, expect, it, vi } from "vitest"

const pveFetch = vi.fn()
vi.mock("@/lib/proxmox/client", () => ({ pveFetch: (...a: unknown[]) => pveFetch(...a) }))
vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: vi.fn(async (id: string) => ({ id, baseUrl: "https://10.42.0.101:8006" })) }))

import { downloadRouteNote, readNodeDownloadProxy } from "./node-download-proxy"

describe("readNodeDownloadProxy (ui#1486)", () => {
  beforeEach(() => {
    pveFetch.mockReset()
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })

  it("reads the HTTP proxy of the cluster's Datacenter options", async () => {
    pveFetch.mockResolvedValue({ keyboard: "fr", http_proxy: "http://user:s3cret@10.42.0.239:3128" })
    await expect(readNodeDownloadProxy("c1")).resolves.toEqual({ url: "http://user:s3cret@10.42.0.239:3128", display: "http://10.42.0.239:3128" })
    expect(pveFetch).toHaveBeenCalledWith({ id: "c1", baseUrl: "https://10.42.0.101:8006" }, "/cluster/options")
  })

  it("has none when the cluster declares none", async () => {
    pveFetch.mockResolvedValue({ keyboard: "fr" })
    await expect(readNodeDownloadProxy("c1")).resolves.toBeNull()
    pveFetch.mockResolvedValue(null)
    await expect(readNodeDownloadProxy("c1")).resolves.toBeNull()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it("downloads directly, as before, when the options cannot be read", async () => {
    pveFetch.mockRejectedValue(new Error("403 Permission check failed\n(/, Sys.Audit)"))
    await expect(readNodeDownloadProxy("c1")).resolves.toBeNull()
    expect(String(vi.mocked(console.warn).mock.calls[0][1])).not.toMatch(/[\r\n]/)
  })

  it("downloads directly when the value cannot be used safely, and says so without printing it", async () => {
    pveFetch.mockResolvedValue({ http_proxy: "https://user:s3cret@proxy:3128" })
    await expect(readNodeDownloadProxy("c1")).resolves.toBeNull()
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).not.toContain("s3cret")
  })
})

describe("downloadRouteNote", () => {
  it("names the proxy without its credentials, or nothing", () => {
    expect(downloadRouteNote({ url: "http://u:p@h:3128", display: "http://h:3128" })).toBe(" (downloads went through the Proxmox HTTP proxy http://h:3128)")
    expect(downloadRouteNote(null)).toBe("")
  })
})
