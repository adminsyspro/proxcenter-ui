import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// The SOAP transport is mocked one level lower (undici's request), as in
// soap.leaseAbort.test.ts: each test hands back the XML vCenter would answer.
const undiciRequest = vi.fn()
vi.mock("undici", () => ({
  request: (...args: any[]) => undiciRequest(...args),
  Agent: class { constructor(_opts?: any) { /* no-op */ } },
}))

import { soapExportSnapshot, soapExportVm, soapLogin, soapPowerOffVm, soapRetrieveServiceContent, soapWaitForNfcLease } from "./soap"

const session = { baseUrl: "https://vcenter", cookie: "vmware_soap_session=abc", insecureTLS: true, propertyCollector: "propertyCollector" } as any
const answer = (...texts: string[]) => {
  for (const text of texts) undiciRequest.mockResolvedValueOnce({ statusCode: 200, headers: {}, body: { text: async () => text } })
}
const FAULT = "<soapenv:Fault><faultstring>Permission denied</faultstring></soapenv:Fault>"
// A fault whose faultstring element is empty or self-closed: the fallback message is used.
const BARE_FAULT = "<soapenv:Fault><faultstring/></soapenv:Fault>"
const SERVICE_CONTENT = `<returnval>
  <rootFolder type="Folder">group-d1</rootFolder>
  <propertyCollector type="PropertyCollector">propertyCollector</propertyCollector>
  <sessionManager type="SessionManager">SessionManager</sessionManager>
  <about><version>8.0.3</version><apiType>VirtualCenter</apiType></about>
</returnval>`

beforeEach(() => { undiciRequest.mockReset() })

describe("soapRetrieveServiceContent", () => {
  it("reads the managed objects and the API of a vCenter", async () => {
    answer(SERVICE_CONTENT)
    expect(await soapRetrieveServiceContent("https://vcenter", false)).toEqual({
      sessionManager: "SessionManager", propertyCollector: "propertyCollector", rootFolder: "group-d1", isVcenter: true, apiVersion: "8.0.3",
    })
  })

  it("falls back to the ESXi host agent names when the reply carries none", async () => {
    answer("<returnval/>")
    expect(await soapRetrieveServiceContent("https://esxi", true)).toEqual({
      sessionManager: "ha-sessionmgr", propertyCollector: "ha-property-collector", rootFolder: "ha-folder-root", isVcenter: false, apiVersion: "",
    })
  })

  it("throws the faultstring of a refused request", async () => {
    answer(FAULT)
    await expect(soapRetrieveServiceContent("https://vcenter", false)).rejects.toThrow("RetrieveServiceContent failed: Permission denied")
    answer(BARE_FAULT)
    await expect(soapRetrieveServiceContent("https://vcenter", false)).rejects.toThrow("RetrieveServiceContent failed: Unknown error")
  })
})

describe("soapLogin", () => {
  it("throws the faultstring of a refused login, or a generic message", async () => {
    answer(SERVICE_CONTENT, "<soapenv:Fault><faultstring>Cannot complete login</faultstring></soapenv:Fault>")
    await expect(soapLogin("https://vcenter", "u", "p", false)).rejects.toThrow("VMware login failed: Cannot complete login")
    answer(SERVICE_CONTENT, "<InvalidLogin/>")
    await expect(soapLogin("https://vcenter", "u", "p", false)).rejects.toThrow("VMware login failed: Authentication failed")
  })
})

describe("task replies", () => {
  it("power off throws the fault vCenter returned", async () => {
    answer(FAULT)
    await expect(soapPowerOffVm(session, "vm-1")).rejects.toThrow("Failed to power off VM: Permission denied")
    answer(BARE_FAULT)
    await expect(soapPowerOffVm(session, "vm-1")).rejects.toThrow(`Failed to power off VM: ${BARE_FAULT}`)
  })

  it("export returns the NFC lease, or throws its fault or a missing lease", async () => {
    answer('<returnval type="HttpNfcLease">session[1]52</returnval>')
    expect(await soapExportVm(session, "vm-1")).toBe("session[1]52")
    answer('<returnval type="HttpNfcLease">session[2]53</returnval>')
    expect(await soapExportSnapshot(session, "snapshot-1")).toBe("session[2]53")
    answer(FAULT)
    await expect(soapExportVm(session, "vm-1")).rejects.toThrow("ExportVm failed: Permission denied")
    answer(FAULT)
    await expect(soapExportSnapshot(session, "snapshot-1")).rejects.toThrow("ExportSnapshot failed: Permission denied")
    answer("<returnval/>")
    await expect(soapExportSnapshot(session, "snapshot-1")).rejects.toThrow("ExportSnapshot did not return an NFC lease")
    answer(BARE_FAULT)
    await expect(soapExportVm(session, "vm-1")).rejects.toThrow(`ExportVm failed: ${BARE_FAULT}`)
    answer(BARE_FAULT)
    await expect(soapExportSnapshot(session, "snapshot-1")).rejects.toThrow(`ExportSnapshot failed: ${BARE_FAULT}`)
    answer("<returnval/>")
    await expect(soapExportVm(session, "vm-1")).rejects.toThrow("ExportVm did not return an NFC lease")
  })
})

describe("soapWaitForNfcLease", () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it("throws the localized message of a lease in error", async () => {
    answer("<name>state</name><val>error</val><localizedMessage>Disk not found</localizedMessage>")
    const waiting = expect(soapWaitForNfcLease(session, "lease-1")).rejects.toThrow("NFC lease error: Disk not found")
    await vi.advanceTimersByTimeAsync(2000)
    await waiting
  })

  it("says the lease error is unknown when vCenter gives no message", async () => {
    answer("<name>state</name><val>error</val>")
    const waiting = expect(soapWaitForNfcLease(session, "lease-1")).rejects.toThrow("NFC lease error: Unknown lease error")
    await vi.advanceTimersByTimeAsync(2000)
    await waiting
  })
})
