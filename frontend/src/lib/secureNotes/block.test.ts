import { describe, expect, it } from "vitest"

import {
  PVE_DESCRIPTION_MAX,
  formatSecureBlock,
  joinSecureBlock,
  looksLikeSecureBlock,
  withoutSecureBlocks,
  parseSecureBlock,
  recoveryKit,
  splitSecureBlock,
  type SecureBlockFields,
} from "./block"

const FIELDS: SecureBlockFields = {
  fingerprint: "0123456789abcdef",
  salt: "AAAAAAAAAAAAAAAAAAAAAA",
  iterations: 600000,
  iv: "BBBBBBBBBBBBBBBB",
  ciphertext: "Q2lwaGVy-dGV4dF9oZXJl",
}

const BLOCK = "<!-- pxc-secure:v1:0123456789abcdef:AAAAAAAAAAAAAAAAAAAAAA:600000:BBBBBBBBBBBBBBBB:Q2lwaGVy-dGV4dF9oZXJl -->"

describe("formatSecureBlock", () => {
  it("writes the fields as one HTML comment, in a fixed order", () => {
    expect(formatSecureBlock(FIELDS)).toBe(BLOCK)
  })
})

describe("parseSecureBlock", () => {
  it("reads back every field of a block it formatted", () => {
    expect(parseSecureBlock(formatSecureBlock(FIELDS))).toEqual({ version: 1, ...FIELDS })
  })

  it("refuses an unknown version", () => {
    expect(parseSecureBlock(BLOCK.replace(":v1:", ":v2:"))).toBeNull()
  })

  it("refuses a fingerprint that is not 16 hex digits", () => {
    expect(parseSecureBlock(BLOCK.replace("0123456789abcdef", "0123456789abcdeg"))).toBeNull()
  })

  it("refuses an iteration count below the floor", () => {
    expect(parseSecureBlock(BLOCK.replace(":600000:", ":1000:"))).toBeNull()
  })

  it("refuses an iteration count above the ceiling", () => {
    expect(parseSecureBlock(BLOCK.replace(":600000:", ":99999999:"))).toBeNull()
  })

  it("refuses text around the block", () => {
    expect(parseSecureBlock(`x${BLOCK}`)).toBeNull()
  })

  it("refuses characters outside base64url in the ciphertext", () => {
    expect(parseSecureBlock(BLOCK.replace("Q2lwaGVy-", "Q2lw<b>-"))).toBeNull()
  })
})

describe("splitSecureBlock", () => {
  it("returns the description untouched when it holds no block", () => {
    expect(splitSecureBlock("Plain **notes**\n")).toEqual({ content: "Plain **notes**\n", block: null })
  })

  it("separates the public notes from a block appended after a blank line", () => {
    expect(splitSecureBlock(`Public notes\n\n${BLOCK}`)).toEqual({ content: "Public notes", block: BLOCK })
  })

  it("finds a block that is the whole description", () => {
    expect(splitSecureBlock(BLOCK)).toEqual({ content: "", block: BLOCK })
  })

  it("finds a block a Proxmox user moved above the public notes", () => {
    expect(splitSecureBlock(`${BLOCK}\nPublic notes`)).toEqual({ content: "Public notes", block: BLOCK })
  })

  it("leaves a malformed block in the public notes, where the user can see it", () => {
    const broken = "<!-- pxc-secure:v1:nothex:x:1:y:z -->"
    expect(splitSecureBlock(`Notes\n\n${broken}`)).toEqual({ content: `Notes\n\n${broken}`, block: null })
  })

  it("keeps an ordinary HTML comment in the public notes", () => {
    expect(splitSecureBlock("Notes <!-- owner: ops -->")).toEqual({ content: "Notes <!-- owner: ops -->", block: null })
  })

  it("treats an empty description as no notes", () => {
    expect(splitSecureBlock("")).toEqual({ content: "", block: null })
  })
})

describe("joinSecureBlock", () => {
  it("appends the block after a blank line", () => {
    expect(joinSecureBlock("Public notes", BLOCK)).toBe(`Public notes\n\n${BLOCK}`)
  })

  it("drops trailing blank lines of the public notes before the block", () => {
    expect(joinSecureBlock("Public notes\n\n\n", BLOCK)).toBe(`Public notes\n\n${BLOCK}`)
  })

  it("writes the block alone when there are no public notes", () => {
    expect(joinSecureBlock("", BLOCK)).toBe(BLOCK)
  })

  it("returns the public notes unchanged when there is no block", () => {
    expect(joinSecureBlock("Public notes\n", null)).toBe("Public notes\n")
  })

  it("round-trips with splitSecureBlock", () => {
    const joined = joinSecureBlock("# Title\n\n| a | b |\n|---|---|", BLOCK)
    expect(splitSecureBlock(joined)).toEqual({ content: "# Title\n\n| a | b |\n|---|---|", block: BLOCK })
  })
})

describe("PVE_DESCRIPTION_MAX", () => {
  it("matches the 8 KiB maxLength of the qemu and lxc description field", () => {
    expect(PVE_DESCRIPTION_MAX).toBe(8192)
  })
})

describe("recoveryKit", () => {
  it("holds what the current passphrase needs to open earlier notes, and nothing else of the key row", () => {
    const previousKeys = [{ fingerprint: "0123456789abcdef", wrappedKey: "A".repeat(80) }]
    const row = { salt: "AAAAAAAAAAAAAAAAAAAAAA", iterations: 210000, proofHash: "a".repeat(64), previousKeys, canReset: true }
    expect(recoveryKit(row)).toEqual({ format: "pxc-secure-kit:v1", salt: "AAAAAAAAAAAAAAAAAAAAAA", iterations: 210000, previousKeys })
  })
})

// A comment shaped like a block that does not parse: its iteration count is below the floor.
const DECOY = "<!-- pxc-secure:v1:0000000000000000:AAAAAAAAAAAAAAAAAAAAAA:000001:AAAAAAAAAAAAAAAA:AA -->"

describe("a lookalike that does not parse", () => {
  it("does not hide the real block placed after it", () => {
    expect(splitSecureBlock(`${DECOY}\n\n${BLOCK}`)).toEqual({ content: DECOY, block: BLOCK })
  })

  it("does not hide the real block placed before it", () => {
    expect(splitSecureBlock(`Public\n\n${BLOCK}\n\n${DECOY}`)).toEqual({ content: `Public\n\n${DECOY}`, block: BLOCK })
  })

  it("stays in the public notes when it is alone", () => {
    expect(splitSecureBlock(`Public ${DECOY}`)).toEqual({ content: `Public ${DECOY}`, block: null })
  })
})

describe("looksLikeSecureBlock", () => {
  it("sees a block", () => {
    expect(looksLikeSecureBlock(`Public\n\n${BLOCK}`)).toBe(true)
  })

  it("sees a lookalike that does not parse", () => {
    expect(looksLikeSecureBlock(`Public ${DECOY}`)).toBe(true)
  })

  it("sees nothing in plain notes, an HTML comment included", () => {
    expect(looksLikeSecureBlock("Public <!-- a comment --> notes")).toBe(false)
  })
})

describe("withoutSecureBlocks", () => {
  it("removes every block and leaves the other text and comments alone", () => {
    expect(withoutSecureBlocks(`Public <!-- plain -->\n\n${BLOCK}\n${BLOCK}`)).toBe("Public <!-- plain -->\n\n\n")
    expect(withoutSecureBlocks("Public notes")).toBe("Public notes")
  })

  it("removes a block cut short, of another version, or percent-encoded", () => {
    expect(withoutSecureBlocks(`Public ${BLOCK.slice(0, 80)}`)).toBe("Public ")
    expect(withoutSecureBlocks(BLOCK.replace(":v1:", ":v2:"))).toBe("")
    expect(withoutSecureBlocks(`#${BLOCK.replaceAll(":", "%3A")}`)).toBe("#")
  })

  it("puts the replacement where the block was", () => {
    expect(withoutSecureBlocks(`Public\n\n${BLOCK}`, "[x]")).toBe("Public\n\n[x]")
  })
})
