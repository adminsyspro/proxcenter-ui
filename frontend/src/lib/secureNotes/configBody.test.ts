import { describe, expect, it } from "vitest"

import { descriptionProblem, keepSecureBlock } from "./configBody"

const BLOCK = "<!-- pxc-secure:v1:0123456789abcdef:AAAAAAAAAAAAAAAAAAAAAA:210000:BBBBBBBBBBBBBBBB:Q2lwaGVydGV4dA -->"
const BLOCK2 = "<!-- pxc-secure:v1:0123456789abcdef:AAAAAAAAAAAAAAAAAAAAAA:210000:CCCCCCCCCCCCCCCC:bmV3Y2lwaGVy -->"

describe("keepSecureBlock", () => {
  it("re-attaches the guest's block to a description written without it", () => {
    const body: Record<string, unknown> = { description: "New notes" }
    expect(keepSecureBlock(body, `Old\n\n${BLOCK}`)).toEqual({ changesBlock: false })
    expect(body.description).toBe(`New notes\n\n${BLOCK}`)
  })

  it("leaves a description alone when the guest has no block", () => {
    const body: Record<string, unknown> = { description: "New notes" }
    expect(keepSecureBlock(body, "Old")).toEqual({ changesBlock: false })
    expect(body.description).toBe("New notes")
  })

  it("lets a description that carries the guest's own block through", () => {
    const body: Record<string, unknown> = { description: `New\n\n${BLOCK}` }
    expect(keepSecureBlock(body, `Old\n\n${BLOCK}`)).toEqual({ changesBlock: false })
    expect(body.description).toBe(`New\n\n${BLOCK}`)
  })

  it("flags a description that carries another block", () => {
    const body: Record<string, unknown> = { description: `New\n\n${BLOCK2}` }
    expect(keepSecureBlock(body, `Old\n\n${BLOCK}`)).toEqual({ changesBlock: true })
  })

  it("flags a block written on a guest that had none", () => {
    expect(keepSecureBlock({ description: BLOCK2 }, "Old")).toEqual({ changesBlock: true })
  })

  it("turns a delete of the description into the block alone", () => {
    const body: Record<string, unknown> = { delete: "description,onboot" }
    expect(keepSecureBlock(body, `Old\n\n${BLOCK}`)).toEqual({ changesBlock: false })
    expect(body).toEqual({ delete: "onboot", description: BLOCK })
  })

  it("drops an emptied delete list", () => {
    const body: Record<string, unknown> = { delete: "description" }
    keepSecureBlock(body, BLOCK)
    expect(body).toEqual({ description: BLOCK })
  })

  it("leaves a delete of the description alone when the guest has no block", () => {
    const body: Record<string, unknown> = { delete: "description" }
    keepSecureBlock(body, "Old")
    expect(body).toEqual({ delete: "description" })
  })

  it("ignores a body that does not touch the description", () => {
    const body: Record<string, unknown> = { onboot: 1 }
    expect(keepSecureBlock(body, BLOCK)).toEqual({ changesBlock: false })
    expect(body).toEqual({ onboot: 1 })
  })
})

describe("descriptionProblem", () => {
  const DECOY = "<!-- pxc-secure:v1:0000000000000000:AAAAAAAAAAAAAAAAAAAAAA:000001:AAAAAAAAAAAAAAAA:AA -->"

  it.each([
    ["no description", {}],
    ["a null description, which is not written", { description: null }],
    ["plain notes", { description: "Owner: legal" }],
    ["notes with a block", { description: `Owner\n\n${BLOCK}` }],
  ])("accepts %s", (_label, body) => {
    expect(descriptionProblem(body)).toBeNull()
  })

  it.each([
    ["a list, which would be written as its text", { description: [BLOCK] }],
    ["a number", { description: 0 }],
    ["a boolean", { description: false }],
    ["an object", { description: { text: "x" } }],
  ])("refuses %s", (_label, body) => {
    expect(descriptionProblem(body)).toBe("description must be a string")
  })

  it("refuses a lookalike of a block that does not parse", () => {
    expect(descriptionProblem({ description: `Owner ${DECOY}` })).toBe("description carries a malformed secure notes block")
  })

  it("refuses a lookalike next to a real block", () => {
    expect(descriptionProblem({ description: `${DECOY}\n\n${BLOCK}` })).toBe("description carries a malformed secure notes block")
  })
})
