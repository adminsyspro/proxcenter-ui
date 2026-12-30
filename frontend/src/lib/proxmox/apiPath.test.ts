import { beforeEach, describe, expect, it, vi } from "vitest"

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }))

vi.mock("undici", async (importOriginal) => ({ ...(await importOriginal<typeof import("undici")>()), request: requestMock }))
vi.mock("../connections/getConnection", () => ({ invalidateConnectionCache: vi.fn() }))
vi.mock("../license/exclusions", async importOriginal => ({ ...(await importOriginal<typeof import("../license/exclusions")>()), isConnectionLicenseExcluded: async () => false }))

const { pveFetch } = await import("./client")
const { pbsFetch } = await import("./pbs-client")

const pve = { baseUrl: "https://pve.example.com:8006", apiToken: "u@pam!t=s" }
const pbs = { baseUrl: "https://pbs.example.com:8007", apiToken: "u@pbs!t:s" }

beforeEach(() => {
  requestMock.mockReset()
  requestMock.mockResolvedValue({ statusCode: 200, body: { text: async () => '{"data":"ok"}' } })
})

// An address drops its "." and ".." segments, however they are written, so a
// name of that form would reach another resource than the one the path names.
describe("a path with a dot segment never leaves", () => {
  for (const segment of ["..", ".", "%2e%2E", ".%2e", "%2e", ".\t."]) {
    for (const path of [`/nodes/n1/qemu/100/snapshot/${segment}`, `/nodes/n1/qemu/100/snapshot/${segment}/config`, `/nodes/n1/qemu/100/snapshot/${segment}?force=1`]) {
      it(JSON.stringify(path), async () => {
        await expect(pveFetch(pve, path, { method: "DELETE" })).rejects.toThrow(/invalid path/i)
        await expect(pbsFetch(pbs, path, { method: "DELETE" })).rejects.toThrow(/invalid path/i)
        expect(requestMock).not.toHaveBeenCalled()
      })
    }
  }
  it("a backslash is a separator too", async () => {
    await expect(pveFetch(pve, "/nodes/n1/qemu/100/snapshot/a\\..\\..")).rejects.toThrow(/invalid path/i)
    expect(requestMock).not.toHaveBeenCalled()
  })
})

describe("names and parameters holding dots are sent", () => {
  for (const path of ["/nodes/pve.example.com/qemu/100/snapshot/v1..2", "/nodes/n1/storage/local/content/local%3Aiso%2F..a.iso", "/nodes/n1/query-url-metadata?url=https://a/../b", "/nodes/n1/x?filepath=..", "/nodes/n1/.../status"]) {
    it(path, async () => {
      await expect(pveFetch(pve, path)).resolves.toBe("ok")
      await expect(pbsFetch(pbs, path)).resolves.toBe("ok")
    })
  }
})
