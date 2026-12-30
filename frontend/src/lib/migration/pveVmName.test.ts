import { describe, it, expect } from "vitest"

import { toPveVmName } from "./pveVmName"

// PVE's own `dns-name` check (PVE::JSONSchema::pve_verify_dns_name).
const PVE_DNS_NAME = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/

describe("toPveVmName", () => {
  it.each([
    ["server01.example.local", "server01.example.local"],
    ["SRV01.Example.LOCAL", "SRV01.Example.LOCAL"],
    ["a--b", "a--b"],
    ["plain", "plain"],
  ])("keeps the name PVE already accepts: %j", (raw, expected) => {
    expect(toPveVmName(raw)).toBe(expected)
  })

  it.each([
    ["SRV_01.corp.local", "SRV-01.corp.local"],
    ["web 01 (old).corp", "web-01-old.corp"],
    ["srv_.corp", "srv.corp"],
    ["a..b", "a.b"],
    ["-lead.corp", "lead.corp"],
    ["db.prod.", "db.prod"],
    [".-a-.-b-.", "a.b"],
    ["été-01.corp", "t--01.corp"],
    ["--my vm--", "my-vm"],
  ])("folds %j to %j", (raw, expected) => {
    expect(toPveVmName(raw)).toBe(expected)
  })

  it("caps at 63 characters without leaving an edge dot or hyphen", () => {
    expect(toPveVmName("a".repeat(80))).toBe("a".repeat(63))
    expect(toPveVmName(`${"x".repeat(62)}.corp`)).toBe("x".repeat(62))
    expect(toPveVmName(`${"x".repeat(62)}-y.corp`)).toBe("x".repeat(62))
  })

  it("falls back when nothing is left", () => {
    expect(toPveVmName("***")).toBe("vm")
    expect(toPveVmName("...---...")).toBe("vm")
    expect(toPveVmName("", "keep-me")).toBe("keep-me")
  })

  it.each([
    "server01.example.local", "SRV_01.corp.local", "web 01 (old).corp", "srv_.corp", "a..b",
    "-lead.corp", "db.prod.", "été-01.corp", `${"x".repeat(62)}.corp`, `${"x".repeat(62)}-y.corp`, " . - _ ",
  ])("always returns a name PVE accepts: %j", raw => {
    expect(toPveVmName(raw)).toMatch(PVE_DNS_NAME)
  })
})
